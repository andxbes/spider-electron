const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const cheerio = require('cheerio');
const {
    resetSpiderStateForTests,
    setFetchForTests,
    resetFetchForTests,
    parseAnchorRel,
    parseMetaRobotsDirective,
    classifyOutlinkKind,
    formatOutlinkTag,
    isCrawlableLink,
    collectPageLinks,
    extractPageTitle,
    extractMetaDescription,
    parseSitemapsFromRobotsTxt,
    fetchSitemapPageUrls,
    enqueueUrl,
    getQueueLength,
    tryClaimUrl,
    getRobotsTxtInfo,
    mergeReferrerMeta,
    crawl,
    startSpider,
    stopSpiderSession,
    getScanSession,
    reportDiscoveredLinks,
    dequeueNextUrl,
    probeDiscoveredLink,
    probeExternalLink,
} = require('../../src/main/spider-logic');
const { setScanSession } = require('../../src/main/crawl-state');
const robotsParser = require('robots-parser');

function mockResponse({ status = 200, headers = {}, body = '' } = {}) {
    const map = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
    return {
        status,
        ok: status >= 200 && status < 300,
        headers: {
            get: (name) => map.get(String(name).toLowerCase()) || '',
            entries: function* entries() {
                for (const [k, v] of map) {
                    yield [k, v];
                }
            },
        },
        text: async () => body,
    };
}

function mockWindow() {
    const events = [];
    return {
        webContents: {
            send: (channel, payload) => {
                events.push({ channel, payload });
            },
        },
        _events: events,
    };
}

describe('spider-logic', () => {
    const fastScan = { requestDelayMs: 0 };

    beforeEach(() => {
        resetSpiderStateForTests();
        resetFetchForTests();
    });

    afterEach(() => {
        resetFetchForTests();
        resetSpiderStateForTests();
    });

    it('parseAnchorRel marks nofollow as restricted', () => {
        const parsed = parseAnchorRel('nofollow sponsored');
        assert.equal(parsed.relFollowAllowed, false);
        assert.match(parsed.relLabel, /nofollow/);
    });

    it('parseMetaRobotsDirective detects blocksFollow', () => {
        assert.equal(parseMetaRobotsDirective('noindex, nofollow').blocksFollow, true);
        assert.equal(parseMetaRobotsDirective('noindex').blocksFollow, false);
        assert.equal(parseMetaRobotsDirective('').metaRobotsStatus, 'allowed');
    });

    it('classifyOutlinkKind uses element and extension', () => {
        assert.equal(classifyOutlinkKind('https://x.com/app.js', { element: 'script' }), 'javascript');
        assert.equal(classifyOutlinkKind('https://x.com/', { element: 'anchor' }), 'html');
        assert.equal(classifyOutlinkKind('https://x.com/style.css', { element: 'stylesheet' }), 'css');
    });

    it('formatOutlinkTag maps elements to selectors', () => {
        assert.equal(formatOutlinkTag({ element: 'anchor' }), 'a[href]');
        assert.equal(formatOutlinkTag({ element: 'script' }), 'script[src]');
    });

    it('isCrawlableLink allows navigation tags only', () => {
        assert.equal(isCrawlableLink({ tag: 'a[href]', external: false }), true);
        assert.equal(isCrawlableLink({ tag: 'script[src]', external: false }), false);
        assert.equal(isCrawlableLink({ tag: 'a[href]', external: true }), false);
    });

    it('collectPageLinks deduplicates and resolves URLs', () => {
        const html = `
            <html><head><title>T</title></head><body>
                <a href="/one">One</a>
                <a href="/one">Dup</a>
                <a href="https://other.com/x">Ext</a>
                <script src="/app.js"></script>
            </body></html>`;
        const $ = cheerio.load(html);
        const links = collectPageLinks($, 'https://example.com/start', 'example.com');
        const urls = links.map((l) => l.url);
        assert.ok(urls.includes('https://example.com/one'));
        assert.ok(urls.some((u) => u.includes('other.com')));
        assert.ok(links.find((l) => l.tag === 'script[src]'));
    });

    it('collectPageLinks reports empty img tags as sentinel media', () => {
        const { EMPTY_IMAGE_URL } = require('../../src/shared/url-utils');
        const html = `
            <html><body>
                <img>
                <img src="">
                <img src="   ">
                <img src="/ok.png" alt="Logo">
                <picture>
                    <source srcset="/pic.webp">
                    <img alt="from picture">
                </picture>
            </body></html>`;
        const $ = cheerio.load(html);
        const links = collectPageLinks($, 'https://example.com/', 'example.com');
        const emptyLinks = links.filter((l) => l.url === EMPTY_IMAGE_URL);
        assert.equal(emptyLinks.length, 3);
        assert.equal(emptyLinks.every((l) => l.emptySrc && l.kind === 'images' && l.tag === 'img'), true);
        assert.equal(emptyLinks.every((l) => l.external === false), true);
        assert.ok(links.some((l) => l.url.endsWith('/ok.png')));
        assert.ok(links.some((l) => l.url.endsWith('/pic.webp')));
        assert.equal(
            emptyLinks.some((l) => l.imgAlt === 'from picture'),
            false,
            'picture fallback img should not count as empty'
        );
    });

    it('collectPageLinks marks img without alt attribute', () => {
        const html = `
            <html><body>
                <img src="/no-alt.png">
                <img src="/empty-alt.png" alt="">
                <img src="/with-alt.png" alt="Logo">
            </body></html>`;
        const $ = cheerio.load(html);
        const links = collectPageLinks($, 'https://example.com/', 'example.com');
        const noAlt = links.find((l) => l.url.endsWith('/no-alt.png'));
        const emptyAlt = links.find((l) => l.url.endsWith('/empty-alt.png'));
        const withAlt = links.find((l) => l.url.endsWith('/with-alt.png'));
        assert.equal(noAlt?.imgAltMissing, true);
        assert.equal(noAlt?.imgAlt, undefined);
        assert.equal(emptyAlt?.imgAltMissing, undefined);
        assert.equal(emptyAlt?.imgAlt, '');
        assert.equal(withAlt?.imgAltMissing, undefined);
        assert.equal(withAlt?.imgAlt, 'Logo');
    });

    it('collectPageLinks adds every img srcset candidate', () => {
        const html = `
            <html><body>
                <img src="/fallback.jpg" srcset="/small.webp 480w, /large.webp 960w">
            </body></html>`;
        const $ = cheerio.load(html);
        const links = collectPageLinks($, 'https://example.com/', 'example.com');
        const srcsetLinks = links.filter((l) => l.tag === 'img[srcset]');
        assert.deepEqual(
            srcsetLinks.map((l) => l.url).sort(),
            [
                'https://example.com/large.webp',
                'https://example.com/small.webp',
            ]
        );
    });

    it('mergeReferrerMeta preserves imgAltMissing from any img edge', () => {
        const { mergeReferrerMeta } = require('../../src/main/crawl-referrers');
        const map = new Map();
        mergeReferrerMeta(map, 'https://example.com/page', {
            tag: 'img[src]',
            text: 'image',
            imgAltMissing: true,
        });
        mergeReferrerMeta(map, 'https://example.com/page', {
            tag: 'img[src]',
            text: 'Logo',
            imgAlt: 'Logo',
        });
        const merged = map.get('https://example.com/page');
        assert.equal(merged.imgAltMissing, true);
        assert.equal(merged.imgAlt, 'Logo');
        assert.equal(merged.imgAltStates.length, 2);
        assert.equal(merged.imgAltStates.some((state) => state.imgAltMissing), true);
        assert.equal(merged.imgAltStates.some((state) => state.imgAlt === 'Logo'), true);
    });

    it('extractPageTitle prefers head title and og fallback', () => {
        const $ = cheerio.load('<html><head><title>Head</title></head></html>');
        assert.equal(extractPageTitle($), 'Head');
        const $og = cheerio.load('<html><head><meta property="og:title" content="OG"></head></html>');
        assert.equal(extractPageTitle($og), 'OG');
    });

    it('extractMetaDescription joins duplicates with semicolon', () => {
        const $ = cheerio.load(`
            <html><head>
                <meta name="description" content="A">
                <meta name="description" content="B">
            </head></html>`);
        assert.equal(extractMetaDescription($), 'A; B');
    });

    it('parseSitemapsFromRobotsTxt extracts sitemap lines', () => {
        const text = 'User-agent: *\nSitemap: https://example.com/sitemap.xml\n';
        assert.deepEqual(parseSitemapsFromRobotsTxt(text), ['https://example.com/sitemap.xml']);
    });

    it('enqueueUrl keeps internal URLs in crawl queue', () => {
        enqueueUrl('https://example.com/', 'N/A', 'example.com');
        enqueueUrl('https://example.com/app.js', 'https://example.com/', 'example.com');
        assert.equal(getQueueLength(), 2);
    });

    it('dequeueNextUrl processes crawl queue in FIFO order', () => {
        enqueueUrl('https://example.com/app.js', 'https://example.com/', 'example.com');
        enqueueUrl('https://example.com/about', 'https://example.com/', 'example.com');
        const first = dequeueNextUrl();
        const second = dequeueNextUrl();
        assert.equal(first.url, 'https://example.com/app.js');
        assert.equal(second.url, 'https://example.com/about');
    });

    it('tryClaimUrl rejects already visited URL', () => {
        assert.equal(tryClaimUrl('https://example.com/1'), true);
        assert.equal(tryClaimUrl('https://example.com/1'), false);
    });

    it('mergeReferrerMeta merges rel flags conservatively', () => {
        const map = new Map();
        mergeReferrerMeta(map, 'https://a', { relFollowAllowed: true, text: 'A' });
        mergeReferrerMeta(map, 'https://a', { relFollowAllowed: false, text: 'B' });
        assert.equal(map.get('https://a').relFollowAllowed, false);
        assert.match(map.get('https://a').text, /A/);
    });

    it('getRobotsTxtInfo reports allowed when no rule', () => {
        const robots = robotsParser('https://example.com/robots.txt', '');
        const info = getRobotsTxtInfo(robots, '', 'https://example.com/page');
        assert.equal(info.robotsAllowed, true);
    });

    it('crawl fetches html page and emits spider-result', async () => {
        const win = mockWindow();
        setFetchForTests(async (url) => {
            if (url.includes('robots.txt')) {
                return mockResponse({ status: 404, body: '' });
            }
            return mockResponse({
                status: 200,
                headers: { 'content-type': 'text/html' },
                body: '<html><head><title>Home</title></head><body><a href="/next">N</a></body></html>',
            });
        });

        await crawl('https://example.com/', 'N/A', win);
        const result = win._events.find((e) => e.channel === 'spider-result');
        assert.ok(result);
        assert.equal(result.payload.status, 200);
        assert.equal(result.payload.title, 'Home');
    });

    it('crawl follows same-host redirect chain', async () => {
        const win = mockWindow();
        setFetchForTests(async (url) => {
            if (url.includes('robots.txt')) {
                return mockResponse({ status: 404 });
            }
            if (url.endsWith('/old')) {
                return mockResponse({ status: 301, headers: { location: '/new' } });
            }
            return mockResponse({
                status: 200,
                headers: { 'content-type': 'text/html' },
                body: '<html><head><title>New</title></head></html>',
            });
        });

        await crawl('https://example.com/old', 'N/A', win);
        const results = win._events.filter((e) => e.channel === 'spider-result');
        assert.equal(results.length, 3);
        const oldRedirect = results.find((e) => (
            e.payload.url === 'https://example.com/old' && e.payload.redirectHopCount === 1
        ));
        assert.ok(oldRedirect);
        assert.equal(oldRedirect.payload.status, 301);
        assert.equal(oldRedirect.payload.redirectFinalUrl, 'https://example.com/new');
        assert.equal(oldRedirect.payload.redirectHopOnly, false);
        assert.equal(results.find((e) => e.payload.title === 'New')?.payload.status, 200);
    });

    it('crawl records http→https redirect without marking infinite when https already visited', async () => {
        const win = mockWindow();
        setFetchForTests(async (url) => {
            if (url.includes('robots.txt')) {
                return mockResponse({ status: 404 });
            }
            if (url.startsWith('http://example.com')) {
                return mockResponse({
                    status: 301,
                    headers: { location: 'https://example.com/' },
                });
            }
            return mockResponse({
                status: 200,
                headers: { 'content-type': 'text/html' },
                body: '<html><head><title>Home</title></head></html>',
            });
        });

        await crawl('https://example.com/', 'N/A', win);
        win._events.length = 0;
        await crawl('http://example.com/', 'N/A', win);

        const summary = win._events.find((e) => (
            e.channel === 'spider-result'
            && e.payload.url === 'http://example.com/'
            && e.payload.redirectHopCount === 1
        ));
        assert.ok(summary, 'http start should keep redirect summary');
        assert.equal(summary.payload.status, 301);
        assert.equal(summary.payload.redirectFinalUrl, 'https://example.com/');
        assert.equal(summary.payload.redirectInfinite, false);
        assert.equal(summary.payload.contentType, '');
    });

    it('crawl marks redirect intermediates as redirectHopOnly', async () => {
        const win = mockWindow();
        setFetchForTests(async (url) => {
            if (url.includes('robots.txt')) {
                return mockResponse({ status: 404 });
            }
            if (url.endsWith('/hop1')) {
                return mockResponse({ status: 302, headers: { location: '/hop2' } });
            }
            if (url.endsWith('/hop2')) {
                return mockResponse({ status: 302, headers: { location: '/final' } });
            }
            return mockResponse({
                status: 200,
                headers: { 'content-type': 'text/html' },
                body: '<html><head><title>Final</title></head></html>',
            });
        });

        await crawl('https://example.com/hop1', 'N/A', win);
        const hop2 = win._events.find((e) => e.payload.url === 'https://example.com/hop2');
        assert.ok(hop2);
        assert.equal(hop2.payload.redirectHopOnly, true);
        const finalPage = win._events.find((e) => e.payload.title === 'Final');
        assert.ok(finalPage);
        assert.notEqual(finalPage.payload.redirectHopOnly, true);
    });

    it('crawl skips robots-blocked URL with status 0 without fetch', async () => {
        const win = mockWindow();
        let pageFetchCount = 0;
        setFetchForTests(async (url) => {
            if (url.includes('robots.txt')) {
                return mockResponse({
                    status: 200,
                    body: 'User-agent: MyElectronSpider/1.0\nDisallow: /secret\n',
                });
            }
            pageFetchCount += 1;
            return mockResponse({
                status: 200,
                headers: { 'content-type': 'text/html' },
                body: '<html><head><title>Hidden Title</title></head><body><a href="/next">N</a></body></html>',
            });
        });

        await crawl('https://example.com/secret', 'N/A', win);
        const result = win._events.find((e) => e.channel === 'spider-result');
        assert.equal(pageFetchCount, 0);
        assert.equal(result.payload.status, 0);
        assert.equal(result.payload.title, '');
        assert.equal(result.payload.robotsAllowed, false);
        assert.equal(getQueueLength(), 0);
    });

    it('crawl fetches robots-blocked URL when respectRobotsTxt is disabled', async () => {
        const { setRespectRobotsTxt } = require('../../src/main/crawl-state');
        setRespectRobotsTxt(false);
        const win = mockWindow();
        let pageFetchCount = 0;
        setFetchForTests(async (url) => {
            if (url.includes('robots.txt')) {
                return mockResponse({
                    status: 200,
                    body: 'User-agent: MyElectronSpider/1.0\nDisallow: /secret\n',
                });
            }
            pageFetchCount += 1;
            return mockResponse({
                status: 200,
                headers: { 'content-type': 'text/html' },
                body: '<html><head><title>Hidden Title</title></head></html>',
            });
        });

        await crawl('https://example.com/secret', 'N/A', win);
        const result = win._events.find((e) => e.channel === 'spider-result');
        assert.equal(pageFetchCount, 1);
        assert.equal(result.payload.status, 200);
        assert.equal(result.payload.title, 'Hidden Title');
        assert.equal(result.payload.robotsAllowed, false);
        assert.match(result.payload.robotsRule, /Disallow/i);
    });

    it('fetchSitemapPageUrls parses urlset', async () => {
        setFetchForTests(async () => mockResponse({
            status: 200,
            body: `<?xml version="1.0"?>
                <urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
                    <url><loc>https://example.com/a</loc></url>
                    <url><loc>https://other.com/b</loc></url>
                </urlset>`,
        }));
        const urls = await fetchSitemapPageUrls('https://example.com/sitemap.xml', 'example.com', new Set());
        assert.deepEqual(urls, ['https://example.com/a']);
    });

    it('crawl respects meta robots nofollow', async () => {
        const win = mockWindow();
        setFetchForTests(async (url) => {
            if (url.includes('robots.txt')) {
                return mockResponse({ status: 404 });
            }
            return mockResponse({
                status: 200,
                headers: { 'content-type': 'text/html' },
                body: '<html><head><meta name="robots" content="nofollow"></head><body><a href="/hidden">x</a></body></html>',
            });
        });

        await crawl('https://example.com/', 'N/A', win);
        assert.equal(getQueueLength(), 0);
    });

    it('reportDiscoveredLinks stub includes robots.txt for internal script', async () => {
        const win = mockWindow();
        setFetchForTests(async (url) => {
            if (url.includes('robots.txt')) {
                return mockResponse({
                    status: 200,
                    body: 'User-agent: MyElectronSpider/1.0\nDisallow: /static/\n',
                });
            }
            return mockResponse({ status: 404 });
        });

        await reportDiscoveredLinks(win, [{
            url: 'https://example.com/static/app.js',
            external: false,
            tag: 'script[src]',
            kind: 'javascript',
            text: '',
        }], 'https://example.com/', 'example.com');

        const batch = win._events.find((e) => e.channel === 'spider-results-batch');
        assert.ok(batch);
        assert.equal(batch.payload[0].robotsAllowed, false);
        assert.match(batch.payload[0].robotsRule, /Disallow/i);
    });

    it('reportDiscoveredLinks blocks internal robots-disallowed links without probe', async () => {
        const win = mockWindow();
        let pageFetchCount = 0;
        setFetchForTests(async (url) => {
            if (url.includes('robots.txt')) {
                return mockResponse({
                    status: 200,
                    body: 'User-agent: MyElectronSpider/1.0\nDisallow: /wp-json/\n',
                });
            }
            pageFetchCount += 1;
            return mockResponse({ status: 200 });
        });

        const oembedUrl = 'http://localhost/wp-json/oembed/1.0/embed?url=http%3A%2F%2Flocalhost%2Fproduct%2Ftest%2F';
        await reportDiscoveredLinks(win, [{
            url: oembedUrl,
            external: false,
            tag: 'link[href]',
            kind: 'html',
            text: 'oembed',
        }], 'http://localhost/', 'localhost');

        assert.equal(getQueueLength(), 0);
        assert.equal(pageFetchCount, 0);
        const batch = win._events.find((e) => e.channel === 'spider-results-batch');
        assert.ok(batch);
        assert.equal(batch.payload[0].status, 0);
        assert.equal(batch.payload[0].robotsAllowed, false);
        assert.match(batch.payload[0].robotsRule, /Disallow/i);
    });

    it('reportDiscoveredLinks enqueues internal media for HTTP probe', async () => {
        const win = mockWindow();
        setFetchForTests(async (url) => {
            if (url.includes('robots.txt')) {
                return mockResponse({ status: 404 });
            }
            if (url.endsWith('/logo.png')) {
                return mockResponse({
                    status: 200,
                    headers: { 'content-type': 'image/png' },
                });
            }
            return mockResponse({ status: 404 });
        });

        await reportDiscoveredLinks(win, [{
            url: 'https://example.com/logo.png',
            external: false,
            tag: 'img[src]',
            kind: 'media',
            text: '',
        }], 'https://example.com/', 'example.com');

        assert.equal(getQueueLength(), 1);
        const item = dequeueNextUrl();
        assert.equal(item.type, 'probe');
        await probeDiscoveredLink(item.url, item.referrer, item.link, win);

        const result = win._events.find((e) => e.channel === 'spider-result');
        assert.equal(result.payload.status, 200);
        assert.equal(result.payload.contentType, 'image/png');
        assert.equal(result.payload.external, false);
        assert.equal(result.payload.fetched, true);
    });

    it('probeDiscoveredLink keeps first-hop redirect status on start URL', async () => {
        const win = mockWindow();
        setFetchForTests(async (url) => {
            if (url.includes('robots.txt')) {
                return mockResponse({ status: 404 });
            }
            if (url.endsWith('/old-asset.png')) {
                return mockResponse({ status: 301, headers: { location: '/new-asset.png' } });
            }
            if (url.endsWith('/new-asset.png')) {
                return mockResponse({
                    status: 200,
                    headers: { 'content-type': 'image/png' },
                });
            }
            return mockResponse({ status: 404 });
        });

        await probeDiscoveredLink(
            'https://example.com/old-asset.png',
            'https://example.com/',
            {
                url: 'https://example.com/old-asset.png',
                external: false,
                tag: 'img[src]',
                kind: 'media',
                text: '',
            },
            win
        );

        const result = win._events.find((e) => e.channel === 'spider-result');
        assert.ok(result);
        assert.equal(result.payload.status, 301);
        assert.equal(result.payload.redirectHopCount, 1);
        assert.equal(result.payload.redirectFinalUrl, 'https://example.com/new-asset.png');
        assert.equal(result.payload.contentType, 'image/png');
    });

    it('probeExternalLink fetches status and content-type even for rel=nofollow', async () => {
        const win = mockWindow();
        let fetchCalls = [];
        setFetchForTests(async (url) => {
            fetchCalls.push(url);
            if (url === 'https://other.com/x') {
                return mockResponse({
                    status: 403,
                    headers: { 'content-type': 'text/html; charset=utf-8' },
                });
            }
            return mockResponse({ status: 404 });
        });

        const link = {
            url: 'https://other.com/x',
            external: true,
            tag: 'a[href]',
            text: 'Ext',
            rel: 'nofollow',
            relFollowAllowed: false,
            relIndexAllowed: null,
            relLabel: 'nofollow',
            kind: 'html',
        };

        await reportDiscoveredLinks(win, [link], 'https://example.com/', 'example.com', { follow: false });
        assert.equal(getQueueLength(), 1);

        const batch = win._events.find((e) => e.channel === 'spider-results-batch');
        assert.ok(batch);
        assert.equal(batch.payload[0].fetched, false);
        assert.equal(batch.payload[0].external, true);

        const item = dequeueNextUrl();
        assert.equal(item.type, 'probe');
        await probeExternalLink(item.url, item.referrer, item.link, win);

        assert.ok(fetchCalls.includes('https://other.com/x'));
        const result = win._events.find((e) => e.channel === 'spider-result');
        assert.equal(result.payload.status, 403);
        assert.equal(result.payload.contentType, 'text/html');
        assert.equal(result.payload.external, true);
        assert.equal(result.payload.fetched, true);
        assert.equal(result.payload.relLabel, 'nofollow');
        assert.notEqual(result.payload.robotsAllowed, undefined);
    });

    it('startSpider honors respectRobotsTxt false after runtime reset', async () => {
        const win = mockWindow();
        setFetchForTests(async (url) => {
            if (url.includes('robots.txt')) {
                return mockResponse({
                    status: 200,
                    body: 'User-agent: MyElectronSpider/1.0\nDisallow: /\n',
                });
            }
            return mockResponse({
                status: 200,
                headers: { 'content-type': 'text/html' },
                body: '<html><head><title>Root</title></head></html>',
            });
        });

        await startSpider('https://example.com/', {
            ...fastScan,
            maxPages: 1,
            concurrency: 1,
            respectRobotsTxt: false,
        }, win);

        const deadline = Date.now() + 3000;
        while (Date.now() < deadline) {
            if (!getScanSession()) {
                break;
            }
            await new Promise((resolve) => setTimeout(resolve, 20));
        }

        const home = win._events.find((e) => (
            e.channel === 'spider-result'
            && e.payload.url === 'https://example.com/'
            && e.payload.title === 'Root'
        ));
        assert.ok(home);
        assert.equal(home.payload.robotsAllowed, false);
    });

    it('startSpider sends basic auth for scan hostname', async () => {
        const win = mockWindow();
        const authHeaders = [];
        setFetchForTests(async (url, options) => {
            if (url.includes('example.com') && !url.includes('other.com')) {
                authHeaders.push(options?.headers?.Authorization);
            }
            if (url.includes('robots.txt')) {
                return mockResponse({ status: 404 });
            }
            return mockResponse({
                status: 200,
                headers: { 'content-type': 'text/html' },
                body: '<html><head><title>Root</title></head></html>',
            });
        });

        await startSpider('https://example.com/', {
            ...fastScan,
            maxPages: 1,
            concurrency: 1,
            authType: 'basic',
            authUsername: 'admin',
            authPassword: 'secret',
        }, win);

        const deadline = Date.now() + 3000;
        while (Date.now() < deadline) {
            if (!getScanSession()) {
                break;
            }
            await new Promise((resolve) => setTimeout(resolve, 20));
        }

        const expected = `Basic ${Buffer.from('admin:secret').toString('base64')}`;
        assert.ok(authHeaders.some((header) => header === expected));
    });

    it('fetchSitemapPageUrls follows same-host redirect', async () => {
        setFetchForTests(async (url) => {
            if (url.endsWith('/sitemap.xml')) {
                return mockResponse({ status: 301, headers: { location: '/sitemap_real.xml' } });
            }
            if (url.endsWith('/sitemap_real.xml')) {
                return mockResponse({
                    status: 200,
                    body: `<?xml version="1.0"?>
                        <urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
                            <url><loc>https://example.com/a</loc></url>
                        </urlset>`,
                });
            }
            return mockResponse({ status: 404 });
        });
        const urls = await fetchSitemapPageUrls('https://example.com/sitemap.xml', 'example.com', new Set());
        assert.deepEqual(urls, ['https://example.com/a']);
    });

    it('startSpider sends custom user agent from settings', async () => {
        const win = mockWindow();
        const userAgents = [];
        setFetchForTests(async (url, options) => {
            userAgents.push(options?.headers?.['User-Agent']);
            if (url.includes('robots.txt')) {
                return mockResponse({ status: 404 });
            }
            return mockResponse({
                status: 200,
                headers: { 'content-type': 'text/html' },
                body: '<html><head><title>Root</title></head></html>',
            });
        });

        await startSpider('https://example.com/', {
            ...fastScan,
            maxPages: 1,
            concurrency: 1,
            userAgentPreset: 'custom',
            userAgentCustom: 'TestCrawler/9.9',
        }, win);

        const deadline = Date.now() + 3000;
        while (Date.now() < deadline) {
            if (!getScanSession()) {
                break;
            }
            await new Promise((resolve) => setTimeout(resolve, 20));
        }

        assert.ok(userAgents.some((ua) => ua === 'TestCrawler/9.9'));
    });

    it('startSpider completes small site scan', async () => {
        const win = mockWindow();
        setFetchForTests(async (url) => {
            if (url.includes('robots.txt')) {
                return mockResponse({ status: 404 });
            }
            if (url.endsWith('/')) {
                return mockResponse({
                    status: 200,
                    headers: { 'content-type': 'text/html' },
                    body: '<html><head><title>Root</title></head><body><a href="/child">c</a></body></html>',
                });
            }
            return mockResponse({
                status: 200,
                headers: { 'content-type': 'text/html' },
                body: '<html><head><title>Child</title></head></html>',
            });
        });

        await startSpider('https://example.com/', { ...fastScan, maxPages: 2, concurrency: 1 }, win);

        const deadline = Date.now() + 3000;
        while (Date.now() < deadline) {
            if (!getScanSession()) {
                break;
            }
            await new Promise((resolve) => setTimeout(resolve, 20));
        }

        assert.equal(getScanSession(), null);
        const end = win._events.find((e) => e.channel === 'spider-end');
        assert.ok(end);
        const results = win._events.filter((e) => e.channel === 'spider-result');
        assert.ok(results.length >= 2);
    });

    it('crawl still enqueues outlinks when scan session is paused', async () => {
        const win = mockWindow();
        setFetchForTests(async (url) => {
            if (url.includes('robots.txt')) {
                return mockResponse({ status: 404 });
            }
            return mockResponse({
                status: 200,
                headers: { 'content-type': 'text/html' },
                body: '<html><head><title>Root</title></head><body><a href="/child">c</a><a href="/other">o</a></body></html>',
            });
        });

        setScanSession({
            paused: true,
            stopped: false,
            finished: false,
        });

        await crawl('https://example.com/', 'N/A', win);

        assert.equal(getQueueLength(), 2);
    });

    it('stopSpiderSession marks running scan as stopped', async () => {
        assert.equal(stopSpiderSession(), false);

        const win = mockWindow();
        let releaseFetch;
        const fetchGate = new Promise((resolve) => {
            releaseFetch = () => resolve();
        });
        setFetchForTests(async (url) => {
            if (url.includes('robots.txt')) {
                return mockResponse({ status: 404 });
            }
            await fetchGate;
            return mockResponse({
                status: 200,
                headers: { 'content-type': 'text/html' },
                body: '<html><head><title>Late</title></head></html>',
            });
        });

        void startSpider('https://example.com/', { ...fastScan, concurrency: 1 }, win);
        await new Promise((resolve) => setTimeout(resolve, 50));

        assert.ok(stopSpiderSession());
        assert.equal(getScanSession()?.stopped, true);

        const resultsBeforeRelease = win._events.filter((e) => e.channel === 'spider-result').length;
        releaseFetch();
        await new Promise((resolve) => setTimeout(resolve, 150));

        const resultsAfterRelease = win._events.filter((e) => e.channel === 'spider-result').length;
        assert.equal(resultsAfterRelease, resultsBeforeRelease);
    });
});
