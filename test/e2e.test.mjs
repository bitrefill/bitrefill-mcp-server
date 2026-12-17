import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const STUB = fileURLToPath(new URL('./fetch-stub.mjs', import.meta.url));
const INVOICE = '11111111-1111-4111-8111-111111111111';

function spawnServer(logFile, apiKey) {
    const env = { ...process.env };
    delete env.NODE_OPTIONS;
    if (apiKey) {
        env.BITREFILL_API_KEY = apiKey;
    } else {
        delete env.BITREFILL_API_KEY;
    }
    env.BITREFILL_E2E_LOG = logFile;
    return new StdioClientTransport({
        command: process.execPath,
        args: ['--import', STUB, 'build/index.js'],
        cwd: ROOT,
        env,
        stderr: 'pipe',
    });
}

function readLog(logFile) {
    try {
        return readFileSync(logFile, 'utf8')
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line));
    } catch (error) {
        if (error.code === 'ENOENT') return [];
        throw error;
    }
}

function text(result) {
    assert.equal(result.isError, undefined);
    return JSON.parse(result.content[0].text);
}

describe('stdio server end to end', () => {
    let transport;
    let client;
    let logFile;

    before(async () => {
        logFile = join(mkdtempSync(join(tmpdir(), 'bitrefill-e2e-')), 'calls.log');
        transport = spawnServer(logFile, 'synthetic-test-key');
        client = new Client({ name: 'e2e', version: '0.0.0' });
        await client.connect(transport);
    });

    after(async () => {
        await client.close();
    });

    it('speaks MCP over stdio and lists the purchase tools', async () => {
        const listed = await client.listTools();
        const names = listed.tools.map((tool) => tool.name);
        assert.ok(names.includes('search-products'));
        assert.ok(names.includes('buy-products'));
        assert.ok(names.includes('get-invoice-by-id'));
        assert.ok(names.includes('pay-invoice'));
    });

    it('reads payment methods without calling the API', async () => {
        const before = readLog(logFile).length;
        const resource = await client.readResource({ uri: 'bitrefill://payment-methods' });
        const methods = JSON.parse(resource.contents[0].text);
        assert.ok(methods.includes('lightning'));
        assert.ok(methods.includes('balance'));
        assert.equal(readLog(logFile).length, before);
    });

    it('searches, creates an unpaid invoice, then sees it confirmed', async () => {
        const found = await client.callTool({
            name: 'search-products',
            arguments: { q: 'lotus', country: 'TH' },
        });
        assert.equal(text(found).data[0].id, 'lotus-th');

        const bought = await client.callTool({
            name: 'buy-products',
            arguments: {
                products: [{ product_id: 'lotus-th', value: '200' }],
                payment_method: 'lightning',
            },
        });
        const invoice = text(bought).data;
        assert.equal(invoice.id, INVOICE);
        assert.equal(invoice.status, 'unpaid');
        assert.equal(invoice.payment.invoice, 'lnbc1synthetic');

        const pending = await client.callTool({
            name: 'get-invoice-by-id',
            arguments: { id: INVOICE },
        });
        assert.equal(text(pending).data.status, 'unpaid');

        const confirmed = await client.callTool({
            name: 'get-invoice-by-id',
            arguments: { id: INVOICE },
        });
        assert.equal(text(confirmed).data.status, 'payment_confirmed');

        const calls = readLog(logFile);
        assert.ok(calls.length >= 4);
        for (const call of calls) {
            assert.ok(call.href.startsWith('https://api.bitrefill.com/v2/'));
            assert.equal(call.authorization, 'Bearer synthetic-test-key');
        }
        const search = calls.find((call) => call.href.includes('/products/search'));
        assert.ok(search.href.includes('q=lotus'));
        assert.equal(search.href.includes('country='), false);
        const buy = calls.find((call) => call.method === 'POST' && call.href.endsWith('/invoices'));
        assert.equal(JSON.parse(buy.body).payment_method, 'lightning');
        assert.equal(calls.some((call) => call.href.endsWith('/pay')), false);
    });

    it('rejects an empty cart before any further request', async () => {
        const before = readLog(logFile).length;
        const result = await client.callTool({
            name: 'buy-products',
            arguments: { products: [] },
        });
        assert.equal(result.isError, true);
        assert.match(result.content[0].text, /products/);
        assert.equal(readLog(logFile).length, before);
    });
});

describe('stdio server without an API key', () => {
    it('stays up and does not offer tools/list', async () => {
        const logFile = join(mkdtempSync(join(tmpdir(), 'bitrefill-e2e-nokey-')), 'calls.log');
        const transport = spawnServer(logFile, undefined);
        const client = new Client({ name: 'e2e', version: '0.0.0' });
        try {
            await client.connect(transport);
            await assert.rejects(client.listTools(), (error) => error.code === -32601);
            assert.deepEqual(readLog(logFile), []);
        } finally {
            await client.close();
        }
    });
});
