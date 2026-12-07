const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const robotsParser = require('robots-parser');
const {
    setFetchForTests,
    resetFetchForTests,
    getRobots,
    shouldBlockByRobotsTxt,
    setScanUserAgent,
    clearScanUserAgent,
} = require('../../src/main/crawl-network');
const { clearCrawlRuntime, setRespectRobotsTxt } = require('../../src/main/crawl-state');

function mockResponse({ status = 200, headers = {}, body = '' } = {}) {
    const map = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
    return {
        status,
        ok: status >= 200 && status < 300,
        headers: {
            get: (name) => map.get(String(name).toLowerCase()) || '',
        },
        text: async () => body,
    };
}

describe('crawl-network robots', () => {
    beforeEach(() => {
        clearCrawlRuntime();
        resetFetchForTests();
        setRespectRobotsTxt(true);
        setScanUserAgent('TestSpider/1.0');
    });

    afterEach(() => {
        resetFetchForTests();
        clearCrawlRuntime();
        clearScanUserAgent();
        setRespectRobotsTxt(true);
    });

    it('shouldBlockByRobotsTxt ignores undefined isAllowed (scheme mismatch)', () => {
        const parser = robotsParser('http://example.com/robots.txt', 'User-agent: *\nDisallow: /secret\n');
        assert.equal(parser.isAllowed('https://example.com/page', 'TestSpider/1.0'), undefined);
        assert.equal(shouldBlockByRobotsTxt(parser, 'https://example.com/page'), false);
        assert.equal(shouldBlockByRobotsTxt(parser, 'http://example.com/secret'), true);
        assert.equal(shouldBlockByRobotsTxt(parser, 'http://example.com/page'), false);
    });

    it('getRobots follows http→https redirect and parses body', async () => {
        const robotsBody = 'User-agent: *\nDisallow: /private\n';
        setFetchForTests(async (url) => {
            if (url === 'http://example.com/robots.txt') {
                return mockResponse({
                    status: 301,
                    headers: { location: 'https://example.com/robots.txt' },
                });
            }
            if (url === 'https://example.com/robots.txt') {
                return mockResponse({ status: 200, body: robotsBody });
            }
            throw new Error(`unexpected fetch ${url}`);
        });

        const { parser, text } = await getRobots(new URL('http://example.com/'));
        assert.equal(text, robotsBody);
        assert.equal(parser.isAllowed('https://example.com/', 'TestSpider/1.0'), true);
        assert.equal(parser.isAllowed('https://example.com/private', 'TestSpider/1.0'), false);
        assert.equal(shouldBlockByRobotsTxt(parser, 'https://example.com/'), false);
        assert.equal(shouldBlockByRobotsTxt(parser, 'https://example.com/private'), true);
    });

    it('getRobots caches by host across http and https page starts', async () => {
        let robotsFetches = 0;
        setFetchForTests(async (url) => {
            if (url.endsWith('/robots.txt')) {
                robotsFetches += 1;
                return mockResponse({ status: 200, body: 'User-agent: *\nDisallow:\n' });
            }
            throw new Error(`unexpected fetch ${url}`);
        });

        await getRobots(new URL('http://example.com/a'));
        await getRobots(new URL('https://example.com/b'));
        assert.equal(robotsFetches, 1);
    });
});
