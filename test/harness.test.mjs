import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

const INVOICE = '11111111-1111-4111-8111-111111111111';
const API = 'https://api.bitrefill.com/v2/';

process.env.BITREFILL_API_KEY = 'synthetic-test-key';

const calls = [];
let failNext = false;
let invoiceReads = 0;

globalThis.fetch = async (url, options = {}) => {
    const href = String(url);
    if (!href.startsWith(API)) {
        throw new Error(`refusing request outside the mocked API: ${href}`);
    }
    const headers = options.headers ?? {};
    calls.push({
        href,
        method: options.method,
        body: options.body,
        authorization: headers.authorization,
    });
    if (failNext) {
        failNext = false;
        throw new Error('synthetic timeout');
    }
    return new Response(JSON.stringify(payloadFor(href, options.method)), {
        status: 200,
        headers: { 'content-type': 'application/json' },
    });
};

function payloadFor(href, method) {
    if (method === 'GET' && href.includes('/products/search')) {
        return { data: [{ id: 'lotus-th', name: 'Lotus TH' }] };
    }
    if (method === 'GET' && href.includes('/products/lotus-th')) {
        return { data: { id: 'lotus-th', name: 'Lotus TH' } };
    }
    if (method === 'POST' && href.endsWith('/invoices')) {
        return {
            data: {
                id: INVOICE,
                status: 'unpaid',
                payment: { method: 'lightning', invoice: 'lnbc1synthetic' },
            },
        };
    }
    if (method === 'POST' && href.endsWith('/pay')) {
        return { data: { id: INVOICE, status: 'complete' } };
    }
    if (method === 'GET' && href.includes(`/invoices/${INVOICE}`)) {
        invoiceReads += 1;
        return {
            data: {
                id: INVOICE,
                status: invoiceReads === 1 ? 'unpaid' : 'payment_confirmed',
            },
        };
    }
    throw new Error(`unexpected mocked request ${method} ${href}`);
}

function body(result) {
    assert.equal(result.content.length, 1);
    return JSON.parse(result.content[0].text);
}

describe('mocked MCP server', () => {
    let client;

    before(async () => {
        const server = new McpServer({ name: 'bitrefill-mcp-server', version: '1.0.0' });
        const { registerToolHandlers } = await import('../build/handlers/tools.js');
        registerToolHandlers(server);
        const linked = InMemoryTransport.createLinkedPair();
        client = new Client({ name: 'harness', version: '0.0.0' });
        await Promise.all([client.connect(linked[0]), server.connect(linked[1])]);
    });

    after(async () => {
        await client.close();
    });

    it('lists invoice tools and their input schemas', async () => {
        const listed = await client.listTools();
        const names = listed.tools.map((tool) => tool.name);
        for (const name of ['search-products', 'product-details', 'buy-products', 'get-invoice-by-id', 'pay-invoice']) {
            assert.ok(names.includes(name), name);
        }
        const buy = listed.tools.find((tool) => tool.name === 'buy-products');
        assert.ok(buy.inputSchema.properties.products);
        assert.ok(buy.inputSchema.properties.payment_method);
        assert.deepEqual(buy.inputSchema.required, ['products']);
    });

    it('looks up a product through the mock', async () => {
        const beforeCount = calls.length;
        const result = await client.callTool({
            name: 'search-products',
            arguments: { q: 'lotus' },
        });
        assert.equal(result.isError, undefined);
        assert.deepEqual(body(result).data[0].id, 'lotus-th');
        assert.equal(calls.at(-1).method, 'GET');
        assert.ok(calls.at(-1).href.includes('/products/search'));
        assert.equal(calls.at(-1).authorization, 'Bearer synthetic-test-key');
        assert.equal(calls.length, beforeCount + 1);
    });

    it('creates an invoice and does not pay it', async () => {
        const result = await client.callTool({
            name: 'buy-products',
            arguments: {
                products: [{ product_id: 'lotus-th', value: '200' }],
                payment_method: 'lightning',
            },
        });
        assert.equal(result.isError, undefined);
        const invoice = body(result).data;
        assert.equal(invoice.id, INVOICE);
        assert.equal(invoice.status, 'unpaid');
        assert.equal(invoice.payment.invoice, 'lnbc1synthetic');
        const post = calls.at(-1);
        assert.equal(post.method, 'POST');
        assert.ok(post.href.endsWith('/invoices'));
        assert.equal(JSON.parse(post.body).payment_method, 'lightning');
    });

    it('returns a pending invoice, then a confirmed one, unchanged', async () => {
        const pending = await client.callTool({
            name: 'get-invoice-by-id',
            arguments: { id: INVOICE },
        });
        assert.equal(body(pending).data.status, 'unpaid');
        const confirmed = await client.callTool({
            name: 'get-invoice-by-id',
            arguments: { id: INVOICE },
        });
        assert.equal(body(confirmed).data.status, 'payment_confirmed');
        assert.equal(confirmed.isError, undefined);
    });

    it('pays from balance only when pay-invoice is called', async () => {
        const result = await client.callTool({
            name: 'pay-invoice',
            arguments: { id: INVOICE },
        });
        assert.equal(body(result).data.status, 'complete');
        const post = calls.at(-1);
        assert.equal(post.method, 'POST');
        assert.ok(post.href.endsWith(`/invoices/${INVOICE}/pay`));
        assert.equal(post.body, undefined);
    });

    it('rejects a bad buy before any request', async () => {
        const beforeCount = calls.length;
        const result = await client.callTool({
            name: 'buy-products',
            arguments: { products: [] },
        });
        assert.equal(result.isError, true);
        assert.match(result.content[0].text, /products/);
        assert.equal(calls.length, beforeCount);
    });

    it('surfaces a failed lookup as a tool error', async () => {
        failNext = true;
        const result = await client.callTool({
            name: 'get-invoice-by-id',
            arguments: { id: INVOICE },
        });
        assert.equal(result.isError, true);
        assert.match(body(result).error, /synthetic timeout/);
    });

    it('sends a second buy as a second request', async () => {
        const beforePosts = calls.filter((call) => call.method === 'POST' && call.href.endsWith('/invoices')).length;
        const args = {
            products: [{ product_id: 'lotus-th', value: '200' }],
            payment_method: 'lightning',
        };
        await client.callTool({ name: 'buy-products', arguments: args });
        await client.callTool({ name: 'buy-products', arguments: args });
        const posts = calls.filter((call) => call.method === 'POST' && call.href.endsWith('/invoices'));
        assert.equal(posts.length, beforePosts + 2);
    });

    it('registers no tools without an API key', async () => {
        const previous = process.env.BITREFILL_API_KEY;
        delete process.env.BITREFILL_API_KEY;
        try {
            const server = new McpServer({ name: 'bitrefill-mcp-server', version: '1.0.0' });
            const { registerToolHandlers } = await import('../build/handlers/tools.js');
            registerToolHandlers(server);
            const linked = InMemoryTransport.createLinkedPair();
            const guest = new Client({ name: 'harness', version: '0.0.0' });
            await Promise.all([guest.connect(linked[0]), server.connect(linked[1])]);
            await assert.rejects(
                guest.listTools(),
                (error) => error.code === -32601
            );
            await guest.close();
        } finally {
            process.env.BITREFILL_API_KEY = previous;
        }
    });

    it('never called a host other than the mocked API', () => {
        assert.ok(calls.length > 0);
        for (const call of calls) {
            assert.ok(call.href.startsWith(API));
            assert.equal(call.authorization, 'Bearer synthetic-test-key');
        }
    });
});
