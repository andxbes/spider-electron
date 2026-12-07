const robotsParser = require('robots-parser');
const { fetch: undiciFetch } = require('undici');
const {
    normalizePageUrl,
    isSameHost,
    isRedirectStatus,
    resolveRedirectTarget,
} = require('../shared/url-utils');
const { getAuthHeadersForUrl } = require('./http-auth');
const { emitSpiderResult } = require('./crawl-hooks');
const { robotsCache, getRespectRobotsTxt } = require('./crawl-state');
const {
    getActiveRobotsUserAgent,
    setActiveRobotsUserAgent,
    buildSpiderResult,
    buildResultWithIndexing,
    getRobotsTxtInfo,
} = require('./crawl-results');
const { DEFAULT_USER_AGENT } = require('../shared/user-agents');
const {
    setScanRequestDelayMs,
    clearScanRequestDelayMs,
    waitBeforeRequest,
} = require('./request-delay');

const FETCH_TIMEOUT_MS = 20_000;
const { MAX_REDIRECT_HOPS } = require('../shared/redirect-chain');

let fetchImpl = undiciFetch;
let scanAuthContext = null;
let scanUserAgent = DEFAULT_USER_AGENT;

function setScanAuthContext(context) {
    scanAuthContext = context;
}

function clearScanAuthContext() {
    scanAuthContext = null;
}

function getScanAuthContext() {
    return scanAuthContext;
}

function setScanUserAgent(userAgent) {
    scanUserAgent = String(userAgent || '').trim() || DEFAULT_USER_AGENT;
    setActiveRobotsUserAgent(scanUserAgent);
}

function getScanUserAgent() {
    return scanUserAgent;
}

function clearScanUserAgent() {
    setScanUserAgent(DEFAULT_USER_AGENT);
}

function setFetchForTests(fn) {
    fetchImpl = fn;
}

function resetFetchForTests() {
    fetchImpl = undiciFetch;
}

async function fetchPage(url, { skipDelay = false, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
    if (!skipDelay) {
        await waitBeforeRequest();
    }
    const authHeaders = scanAuthContext
        ? getAuthHeadersForUrl(url, scanAuthContext.hostname, scanAuthContext)
        : {};
    const timeout = Math.max(1, Number(timeoutMs) || FETCH_TIMEOUT_MS);
    return fetchImpl(url, {
        signal: AbortSignal.timeout(timeout),
        redirect: 'manual',
        headers: { 'User-Agent': getScanUserAgent(), ...authHeaders },
    });
}

async function timedFetch(url) {
    const startedAt = performance.now();
    const response = await fetchPage(url);
    return {
        response,
        getElapsedMs() {
            return Math.round(performance.now() - startedAt);
        },
    };
}

async function fetchRobotsTxt(startRobotsUrl) {
    let currentUrl = startRobotsUrl;
    const seen = new Set();
    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
        if (seen.has(currentUrl)) {
            return { robotsUrl: currentUrl, text: '' };
        }
        seen.add(currentUrl);

        const response = await fetchPage(currentUrl);
        if (isRedirectStatus(response.status)) {
            const nextUrl = resolveRedirectTarget(currentUrl, response.headers.get('location'));
            if (!nextUrl || !isSameHost(nextUrl, new URL(startRobotsUrl).hostname)) {
                return { robotsUrl: currentUrl, text: '' };
            }
            currentUrl = nextUrl;
            continue;
        }
        if (response.ok) {
            return { robotsUrl: currentUrl, text: await response.text() };
        }
        return { robotsUrl: currentUrl, text: '' };
    }
    return { robotsUrl: currentUrl, text: '' };
}

async function getRobots(urlObject) {
    const host = urlObject.host;
    if (robotsCache.has(host)) {
        return robotsCache.get(host);
    }

    const startRobotsUrl = `${urlObject.protocol}//${urlObject.host}/robots.txt`;
    let robotsUrl = startRobotsUrl;
    let text = '';
    try {
        const fetched = await fetchRobotsTxt(startRobotsUrl);
        robotsUrl = fetched.robotsUrl;
        text = fetched.text;
    } catch {
        // robots.txt відсутній — вважаємо все дозволеним
    }

    const entry = {
        parser: robotsParser(robotsUrl, text),
        text,
    };
    robotsCache.set(host, entry);
    return entry;
}

async function getRobotsTxtFieldsForUrl(url) {
    try {
        const urlObject = new URL(url);
        const { parser, text } = await getRobots(urlObject);
        return getRobotsTxtInfo(parser, text, url);
    } catch {
        return {
            robotsAllowed: null,
            robotsRule: '',
        };
    }
}

/** Sync robots fields from cache only (no fetch) — for end-of-scan payload. */
function getRobotsTxtFieldsFromCache(url) {
    try {
        const urlObject = new URL(url);
        const cached = robotsCache.get(urlObject.host);
        if (!cached) {
            return {
                robotsAllowed: null,
                robotsRule: '',
            };
        }
        return getRobotsTxtInfo(cached.parser, cached.text, url);
    } catch {
        return {
            robotsAllowed: null,
            robotsRule: '',
        };
    }
}

function shouldBlockByRobotsTxt(parser, url) {
    if (!getRespectRobotsTxt()) {
        return false;
    }
    // robots-parser returns undefined when URL host/scheme ≠ robots.txt URL
    // (напр. http-robots vs https-сторінка) — це не явна заборона.
    return parser.isAllowed(url, getActiveRobotsUserAgent()) === false;
}

async function isInternalRobotsDisallowed(url, allowedHostname) {
    if (!getRespectRobotsTxt()) {
        return false;
    }
    try {
        const absoluteUrl = normalizePageUrl(url);
        if (!isSameHost(absoluteUrl, allowedHostname)) {
            return false;
        }
        const fields = await getRobotsTxtFieldsForUrl(absoluteUrl);
        return fields.robotsAllowed === false;
    } catch {
        return false;
    }
}

function sendRobotsBlockedResult(browserWindow, robots, robotsText, url, referrers) {
    console.log(`Заблоковано robots.txt: ${url}`);
    emitSpiderResult(browserWindow, buildResultWithIndexing(
        robots,
        robotsText,
        url,
        {
            status: 0,
            url,
            title: '',
            referrers,
        }
    ));
}

module.exports = {
    DEFAULT_USER_AGENT,
    getScanUserAgent,
    setScanUserAgent,
    clearScanUserAgent,
    setScanRequestDelayMs,
    clearScanRequestDelayMs,
    FETCH_TIMEOUT_MS,
    MAX_REDIRECT_HOPS,
    setFetchForTests,
    resetFetchForTests,
    setScanAuthContext,
    clearScanAuthContext,
    getScanAuthContext,
    fetchPage,
    timedFetch,
    getRobots,
    getRobotsTxtFieldsForUrl,
    getRobotsTxtFieldsFromCache,
    isInternalRobotsDisallowed,
    shouldBlockByRobotsTxt,
    sendRobotsBlockedResult,
};
