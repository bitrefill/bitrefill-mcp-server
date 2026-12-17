/**
 * Loaded with node --import before build/index.js.
 * Replaces fetch so the stdio process cannot reach Bitrefill.
 */
import { appendFileSync } from 'node:fs';

const API = 'https://api.bitrefill.com/v2/';
const INVOICE = '11111111-1111-4111-8111-111111111111';
const logFile = process.env.BITREFILL_E2E_LOG;
let invoiceReads = 0;

function record(entry) {
    if (logFile) {
        appendFileSync(logFile, `${JSON.stringify(entry)}\n`);
    }
}

function payloadFor(href, method) {
    if (method === 'GET' && href.includes('/products/search')) {
        return { data: [{ id: 'lotus-th', name: 'Lotus TH' }] };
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

globalThis.fetch = async (url, options = {}) => {
    const href = String(url);
    if (!href.startsWith(API)) {
        throw new Error(`refusing request outside the mocked API: ${href}`);
    }
    const headers = options.headers ?? {};
    record({
        href,
        method: options.method,
        body: options.body ?? null,
        authorization: headers.authorization ?? null,
    });
    return new Response(JSON.stringify(payloadFor(href, options.method)), {
        status: 200,
        headers: { 'content-type': 'application/json' },
    });
};
