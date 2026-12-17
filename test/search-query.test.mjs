import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

process.env.BITREFILL_API_KEY = 'synthetic-test-key';

const calls = [];

globalThis.fetch = async (url) => {
    const href = String(url);
    if (!href.startsWith('https://api.bitrefill.com/v2/')) {
        throw new Error(`refusing request outside the mocked API: ${href}`);
    }
    calls.push(href);
    return new Response(JSON.stringify({ data: [{ id: 'amazon-us' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
    });
};

const { SearchService } = await import('../build/services/search.js');

describe('search query', () => {
    it('rejects whitespace instead of browsing the catalog', async () => {
        const before = calls.length;
        await assert.rejects(
            () => SearchService.searchProducts({ q: '   ' }),
            /Too small|>=1/
        );
        assert.equal(calls.length, before);
    });

    it('trims a real query and does not send browse filters to search', async () => {
        await SearchService.searchProducts({ q: '  amazon  ', country: 'US', category: 'retail' });
        const href = calls.at(-1);
        assert.ok(href.includes('/products/search'));
        assert.ok(href.includes('q=amazon'));
        assert.equal(href.includes('country='), false);
        assert.equal(href.includes('category='), false);
    });

    it('sends country and category when browsing', async () => {
        await SearchService.searchProducts({ country: 'US', category: 'retail' });
        const href = calls.at(-1);
        assert.equal(href.includes('/products/search'), false);
        assert.ok(href.includes('country=US'));
        assert.ok(href.includes('category=retail'));
    });
});
