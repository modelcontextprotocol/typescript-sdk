/**
 * `toNodeHandler(handler)` — the Node `(req, res, parsedBody?)` adapter over a
 * web-standard `McpHttpHandler`. Covers the request-stream conversion, the
 * pre-parsed-body path (the documented `express.json()` mounting), `req.auth`
 * pass-through, HTTP/2 pseudo-header skipping, and write-backpressure pacing.
 *
 * These tests previously lived in `@modelcontextprotocol/server`'s
 * `createMcpHandler.test.ts` as the `.node` face tests; the body of the
 * adapter is unchanged, only its home moved.
 */
import { once } from 'node:events';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';

import { CLIENT_CAPABILITIES_META_KEY, CLIENT_INFO_META_KEY, PROTOCOL_VERSION_META_KEY } from '@modelcontextprotocol/core-internal';
import type { McpRequestContext } from '@modelcontextprotocol/server';
import { createMcpHandler, McpServer, WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/server';
import { listenOnRandomPort } from '@modelcontextprotocol/test-helpers';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import * as z from 'zod/v4';

import type { NodeServerResponseLike } from '../src/toNodeHandler';
import { toNodeHandler, toWebRequest } from '../src/toNodeHandler';

const MODERN_REVISION = '2026-07-28';

const ENVELOPE = {
    [PROTOCOL_VERSION_META_KEY]: MODERN_REVISION,
    [CLIENT_INFO_META_KEY]: { name: 'node-adapter-test-client', version: '3.2.1' },
    [CLIENT_CAPABILITIES_META_KEY]: { elicitation: { form: {} } }
};

function modernToolsCall(name: string, args: Record<string, unknown>): unknown {
    return {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args, _meta: ENVELOPE }
    };
}

/** SEP-2243 standard headers a conformant client derives from a modern body. */
function bodyDerivedStandardHeaders(body: unknown): Record<string, string> {
    if (body === null || typeof body !== 'object' || Array.isArray(body)) return {};
    const b = body as { method?: unknown; params?: { name?: unknown; uri?: unknown; _meta?: Record<string, unknown> } };
    const claimedVersion = b.params?._meta?.[PROTOCOL_VERSION_META_KEY];
    if (b.params === undefined || typeof claimedVersion !== 'string') return {};
    const out: Record<string, string> = { 'mcp-protocol-version': claimedVersion };
    if (typeof b.method === 'string') out['mcp-method'] = b.method;
    const name = b.method === 'resources/read' ? b.params.uri : b.params.name;
    if (typeof name === 'string') out['mcp-name'] = name;
    return out;
}

function testFactory(): { factory: (ctx: McpRequestContext) => McpServer; contexts: McpRequestContext[] } {
    const contexts: McpRequestContext[] = [];
    const factory = (ctx: McpRequestContext): McpServer => {
        contexts.push(ctx);
        const mcpServer = new McpServer({ name: 'node-adapter-test-server', version: '1.0.0' });
        mcpServer.registerTool('echo', { inputSchema: z.object({ text: z.string() }) }, async ({ text }) => ({
            content: [{ type: 'text', text }]
        }));
        mcpServer.registerTool('whoami', { inputSchema: z.object({}) }, async (_args, ctx2) => ({
            content: [{ type: 'text', text: ctx2.http?.authInfo?.clientId ?? 'anonymous' }]
        }));
        mcpServer.registerTool('progress-then-echo', { inputSchema: z.object({ text: z.string() }) }, async ({ text }, ctx2) => {
            await ctx2.mcpReq.notify({ method: 'notifications/progress', params: { progressToken: 'tok', progress: 1 } });
            return { content: [{ type: 'text', text }] };
        });
        return mcpServer;
    };
    return { factory, contexts };
}

describe('toNodeHandler', () => {
    it('serves through the duck-typed Node adapter, reading the request stream when no parsed body is given', async () => {
        const { factory } = testFactory();
        const node = toNodeHandler(createMcpHandler(factory));

        const { req, res, body } = nodeRequestResponse(modernToolsCall('echo', { text: 'node face' }));
        // Express mounts pass `next` as the third argument; a function is never a parsed body.
        await node(req, res, () => {});
        expect(res.statusCode).toBe(200);
        expect(await body()).toContain('node face');
    });

    it('prefers a pre-parsed body over the request stream', async () => {
        const { factory } = testFactory();
        const node = toNodeHandler(createMcpHandler(factory));

        const parsed = modernToolsCall('echo', { text: 'pre-parsed' });
        const { req, res, body } = nodeRequestResponse(undefined);
        Object.assign(req.headers, bodyDerivedStandardHeaders(parsed));
        await node(req, res, parsed);
        expect(res.statusCode).toBe(200);
        expect(await body()).toContain('pre-parsed');
    });

    it('serves a pre-parsed legacy body on the default fallback (the documented express.json mounting)', async () => {
        const { factory, contexts } = testFactory();
        const node = toNodeHandler(createMcpHandler(factory));

        // The documented Express mounting: express.json() consumed the stream
        // and hands the parsed object as the third argument; the raw headers
        // still describe the original (already-consumed) bytes.
        const legacyMessage = { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'echo', arguments: { text: 'node legacy' } } };
        const { req, res, body } = nodeRequestResponse(undefined);
        req.headers['content-length'] = '999';
        req.headers['transfer-encoding'] = 'chunked';
        await node(req, res, legacyMessage);

        expect(res.statusCode).toBe(200);
        expect(await body()).toContain('node legacy');
        expect(contexts).toHaveLength(1);
        expect(contexts[0]?.era).toBe('legacy');
    });

    it('forwards req.auth from upstream middleware as pass-through authInfo', async () => {
        const { factory } = testFactory();
        const node = toNodeHandler(createMcpHandler(factory));

        const { req, res, body } = nodeRequestResponse(modernToolsCall('whoami', {}));
        req.auth = { token: 'verified', clientId: 'node-client', scopes: [] };
        await node(req, res);
        expect(res.statusCode).toBe(200);
        expect(await body()).toContain('node-client');
    });

    it('skips HTTP/2 pseudo-headers when copying node request headers', async () => {
        const { factory } = testFactory();
        const node = toNodeHandler(createMcpHandler(factory));

        const { req, res, body } = nodeRequestResponse(modernToolsCall('echo', { text: 'http2 served' }));
        Object.assign(req.headers, {
            ':method': 'POST',
            ':path': '/mcp',
            ':scheme': 'http',
            ':authority': 'localhost:3000'
        });
        await node(req, res);

        expect(res.statusCode).toBe(200);
        expect(await body()).toContain('http2 served');
    });

    it('waits for drain before writing the next chunk when res.write reports backpressure', async () => {
        const { factory } = testFactory();
        const node = toNodeHandler(createMcpHandler(factory));

        const writes: string[] = [];
        const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
        const res: NodeServerResponseLike & { statusCode: number } = {
            statusCode: 0,
            writeHead(statusCode: number) {
                this.statusCode = statusCode;
                return this;
            },
            write(chunk: string | Uint8Array) {
                writes.push(typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk));
                // Always report a full buffer.
                return false;
            },
            end() {
                return this;
            },
            on(event: string, listener: (...args: unknown[]) => void) {
                const existing = listeners.get(event) ?? [];
                existing.push(listener);
                listeners.set(event, existing);
                return this;
            }
        };
        const emitDrain = () => {
            for (const listener of listeners.get('drain') ?? []) {
                listener();
            }
        };

        // The default (auto) response mode streams this exchange over SSE, so
        // the loop sees at least two chunks (the progress frame and the result).
        const { req } = nodeRequestResponse(modernToolsCall('progress-then-echo', { text: 'paced' }));
        const served = node(req, res);

        await vi.waitFor(() => expect(writes.length).toBe(1));
        // With the buffer reported full and no drain yet, no further chunk is written.
        await new Promise(resolve => setTimeout(resolve, 25));
        expect(writes).toHaveLength(1);

        // Draining releases the loop chunk by chunk until the stream completes.
        const pump = setInterval(emitDrain, 5);
        await served;
        clearInterval(pump);

        const streamed = writes.join('');
        expect(writes.length).toBeGreaterThan(1);
        expect(streamed).toContain('notifications/progress');
        expect(streamed).toContain('paced');
    });

    it('does not park on backpressure when the client closes without ever draining', async () => {
        const { factory } = testFactory();
        const node = toNodeHandler(createMcpHandler(factory));

        const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
        let writeCount = 0;
        const res: NodeServerResponseLike & { statusCode: number } = {
            statusCode: 0,
            writeHead(statusCode: number) {
                this.statusCode = statusCode;
                return this;
            },
            write() {
                writeCount += 1;
                // Always report a full buffer; 'drain' will never fire.
                return false;
            },
            end() {
                return this;
            },
            on(event: string, listener: (...args: unknown[]) => void) {
                const existing = listeners.get(event) ?? [];
                existing.push(listener);
                listeners.set(event, existing);
                return this;
            }
        };
        const emitClose = () => {
            for (const listener of listeners.get('close') ?? []) {
                listener();
            }
        };

        const { req } = nodeRequestResponse(modernToolsCall('progress-then-echo', { text: 'gone' }));
        const served = node(req, res);

        // The first chunk is written, then the loop waits for drain.
        await vi.waitFor(() => expect(writeCount).toBe(1));
        // The client vanishes mid-stream: 'close' fires, 'drain' never does.
        emitClose();

        // The handler promise must resolve — racing the abort signal against
        // the drain wait releases the loop instead of parking forever.
        await expect(
            Promise.race([served, new Promise((_, reject) => setTimeout(() => reject(new Error('parked')), 500))])
        ).resolves.toBeUndefined();
    });

    it('lets a session reopen its GET stream right after the socket drops', async () => {
        const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: () => 'session' });
        await new McpServer({ name: 'sessionful', version: '1.0.0' }).connect(transport);
        const getStatuses: number[] = [];
        const node = toNodeHandler({
            fetch: async request => {
                const response = await transport.handleRequest(request);
                if (request.method === 'GET') getStatuses.push(response.status);
                return response;
            }
        });
        const dropped = vi.fn();
        const server = createServer((req, res) => {
            if (req.method === 'GET') res.on('close', dropped);
            void node(req, res);
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
        const openStream = () => void fetch(url, { headers: { accept: 'text/event-stream', 'mcp-session-id': 'session' } }).catch(() => {});

        try {
            const params = { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'client', version: '1.0.0' } };
            const initialized = await fetch(url, {
                method: 'POST',
                headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
                body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params })
            });
            await initialized.text();
            openStream();
            await vi.waitFor(() => expect(getStatuses).toEqual([200]));

            server.closeAllConnections();
            await vi.waitFor(() => expect(dropped).toHaveBeenCalled());
            openStream();

            await vi.waitFor(() => expect(getStatuses).toEqual([200, 200]));
        } finally {
            await transport.close();
            server.closeAllConnections();
            server.close();
        }
    });

    it('does not close a stateless server before its handler has sent anything when the client left early', async () => {
        const outcome = vi.fn();
        const handler = createMcpHandler(() => {
            const server = new McpServer({ name: 'stateless', version: '1.0.0' }, { capabilities: { logging: {} } });
            server.registerTool('work', {}, async ctx => {
                await new Promise(resolve => setTimeout(resolve, 10));
                await ctx.mcpReq.log('info', 'working').then(() => outcome('sent'), outcome);
                return { content: [] };
            });
            return server;
        });

        const { req, res } = nodeRequestResponse({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'work' } });
        res.destroyed = true;
        await toNodeHandler(handler)(req, res);

        await vi.waitFor(() => expect(outcome).toHaveBeenCalledExactlyOnceWith('sent'));
    });

    it('does not park on backpressure when the response was already destroyed before the adapter listened', async () => {
        // 'close' fired during async middleware BEFORE toNodeHandler registered
        // its listener — `res.destroyed` is the entry-time witness. The
        // adapter must seed the abort from it so the drain wait cannot park.
        const { factory } = testFactory();
        const node = toNodeHandler(createMcpHandler(factory));

        const res: NodeServerResponseLike & { statusCode: number } = {
            statusCode: 0,
            destroyed: true,
            writeHead(statusCode: number) {
                this.statusCode = statusCode;
                return this;
            },
            write() {
                // Always report a full buffer; 'drain' will never fire and
                // 'close' already happened (no listener will ever be called).
                return false;
            },
            end() {
                return this;
            },
            on() {
                return this;
            }
        };

        const { req } = nodeRequestResponse(modernToolsCall('progress-then-echo', { text: 'gone' }));
        const served = node(req, res);

        // The handler promise must resolve — the entry-time `destroyed` check
        // seeds the abort signal so the drain race releases immediately.
        await expect(
            Promise.race([served, new Promise((_, reject) => setTimeout(() => reject(new Error('parked')), 500))])
        ).resolves.toBeUndefined();
    });

    it('answers with a 500 JSON-RPC error when handler.fetch throws (closed handler)', async () => {
        const { factory } = testFactory();
        const handler = createMcpHandler(factory);
        await handler.close();
        const node = toNodeHandler(handler);

        const parsed = modernToolsCall('echo', { text: 'late' });
        const { req, res, body } = nodeRequestResponse(undefined);
        Object.assign(req.headers, bodyDerivedStandardHeaders(parsed));
        await node(req, res, parsed);
        expect(res.statusCode).toBe(500);
        const payload = JSON.parse(await body()) as { error: { code: number }; id: unknown };
        expect(payload.error.code).toBe(-32_603);
        expect(payload.id).toBe(1);
    });

    it('reports the adapter-level fallback error to onerror before answering 500', async () => {
        const thrown = new Error('fetch boom');
        const onerror = vi.fn();
        const node = toNodeHandler(
            {
                fetch: () => {
                    throw thrown;
                }
            },
            { onerror }
        );

        const parsed = modernToolsCall('echo', { text: 'late' });
        const { req, res, body } = nodeRequestResponse(undefined);
        Object.assign(req.headers, bodyDerivedStandardHeaders(parsed));
        await node(req, res, parsed);

        expect(onerror).toHaveBeenCalledTimes(1);
        expect(onerror).toHaveBeenCalledWith(thrown);
        expect(res.statusCode).toBe(500);
        const payload = JSON.parse(await body()) as { error: { code: number }; id: unknown };
        expect(payload.error.code).toBe(-32_603);
        expect(payload.id).toBe(1);
    });

    it('still answers 500 when the onerror callback itself throws', async () => {
        const node = toNodeHandler(
            {
                fetch: () => {
                    throw new Error('fetch boom');
                }
            },
            {
                onerror: () => {
                    throw new Error('reporter boom');
                }
            }
        );

        const parsed = modernToolsCall('echo', { text: 'late' });
        const { req, res, body } = nodeRequestResponse(undefined);
        Object.assign(req.headers, bodyDerivedStandardHeaders(parsed));
        await node(req, res, parsed);

        expect(res.statusCode).toBe(500);
        const payload = JSON.parse(await body()) as { error: { code: number }; id: unknown };
        expect(payload.error.code).toBe(-32_603);
        expect(payload.id).toBe(1);
    });

    it('does not report a client that disconnects mid-upload as a server error', async () => {
        const onerror = vi.fn();
        const node = toNodeHandler(createMcpHandler(testFactory().factory, { onerror }), { onerror });
        const server = createServer();
        onTestFinished(() => void server.close());

        const upload = httpRequest(await listenOnRandomPort(server), {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'content-length': 1000 }
        });
        upload.write('{"jsonrpc":');
        const [req, res] = await once(server, 'request');
        const handled = node(req, res);
        upload.destroy();
        await Promise.all([handled, once(upload, 'error')]);

        expect(onerror).not.toHaveBeenCalled();
        expect(res.statusCode).toBe(499);
    });

    it('still reports a handler failure when the client has already disconnected', async () => {
        const onerror = vi.fn();
        const handler = createMcpHandler(testFactory().factory);
        await handler.close();

        const { req, res } = nodeRequestResponse(modernToolsCall('echo', { text: 'late' }));
        res.destroyed = true;
        await toNodeHandler(handler, { onerror })(req, res);

        expect(onerror).toHaveBeenCalledExactlyOnceWith(new Error('This MCP handler has been closed'));
        expect(res.statusCode).toBe(500);
    });

    it('answers 413 and never calls handler.fetch when the request stream exceeds the body size limit', async () => {
        const fetch = vi.fn(async () => new Response(null, { status: 200 }));
        const onerror = vi.fn();
        const node = toNodeHandler({ fetch }, { onerror });

        const { req, res, body } = nodeRequestResponse(undefined);
        const chunks = Array.from({ length: 8 }, () => new Uint8Array(1024 * 1024));
        await node(Object.assign(Readable.from(chunks), { method: req.method, url: req.url, headers: req.headers }), res);

        expect(res.statusCode).toBe(413);
        expect(res.headers?.['connection']).toBe('close');
        expect(JSON.parse(await body())).toEqual({
            jsonrpc: '2.0',
            error: { code: -32_000, message: expect.stringMatching(/^Payload Too Large/) },
            id: null
        });
        expect(fetch).not.toHaveBeenCalled();
        expect(onerror).not.toHaveBeenCalled();
    });

    it('answers 413 without reading the stream when Content-Length exceeds the body size limit', async () => {
        const fetch = vi.fn(async () => new Response(null, { status: 200 }));
        const { req, res } = nodeRequestResponse(undefined);
        const next = vi.fn(async () => ({ done: false, value: new Uint8Array(1024) }));
        const headers = { ...req.headers, 'content-length': String(4 * 1024 * 1024 + 1) };
        await toNodeHandler({ fetch })({ [Symbol.asyncIterator]: () => ({ next }), method: 'POST', url: req.url, headers }, res);
        expect(res.statusCode).toBe(413);
        expect(fetch).not.toHaveBeenCalled();
        expect(next).not.toHaveBeenCalled();
    });

    it('maxRequestBodySize moves the adapter bound, and the toWebRequest rejection is recognisable by name and status', async () => {
        const fetch = vi.fn(async () => new Response(null, { status: 200 }));
        const { req, res } = nodeRequestResponse(undefined);
        const twoKiB = Object.assign(Readable.from([new Uint8Array(2048)]), { method: req.method, url: req.url, headers: req.headers });
        await toNodeHandler({ fetch }, { maxRequestBodySize: 1024 })(twoKiB, res);
        expect(res.statusCode).toBe(413);
        expect(fetch).not.toHaveBeenCalled();

        const roomy = nodeRequestResponse(undefined);
        const fiveMiB = Object.assign(Readable.from(Array.from({ length: 5 }, () => new Uint8Array(1024 * 1024).fill(0x20))), {
            method: 'POST',
            url: roomy.req.url,
            headers: roomy.req.headers
        });
        await toNodeHandler({ fetch }, { maxRequestBodySize: 8 * 1024 * 1024 })(fiveMiB, roomy.res);
        expect(roomy.res.statusCode).toBe(200);
        expect(fetch).toHaveBeenCalledTimes(1);

        const rejection = await toWebRequest(
            {
                [Symbol.asyncIterator]: () => ({ next: async () => ({ done: false, value: new Uint8Array(2048) }) }),
                method: 'POST',
                url: '/mcp',
                headers: {}
            },
            undefined,
            { maxRequestBodySize: 1024 }
        ).catch((error: unknown) => error);
        expect(rejection).toBeInstanceOf(Error);
        expect(rejection).toMatchObject({
            name: 'RequestBodyTooLargeError',
            status: 413,
            message: expect.stringMatching(/must not exceed 1024 bytes/)
        });

        expect(() => toNodeHandler({ fetch }, { maxRequestBodySize: 0 })).toThrow(RangeError);
    });
});

/* ------------------------------------------------------------------------ *
 * Node face fixtures (duck-typed, no real sockets)
 * ------------------------------------------------------------------------ */

interface FakeNodeResponse extends NodeServerResponseLike {
    statusCode: number;
    headers: Record<string, string | string[]> | undefined;
}

function nodeRequestResponse(body: unknown): {
    req: Readable & {
        method: string;
        url: string;
        headers: Record<string, string>;
        auth?: { token: string; clientId: string; scopes: string[] };
    };
    res: FakeNodeResponse;
    body: () => Promise<string>;
} {
    const payload = body === undefined ? [] : [JSON.stringify(body)];
    const req = Object.assign(Readable.from(payload), {
        method: 'POST',
        url: '/mcp',
        headers: {
            host: 'localhost:3000',
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            ...bodyDerivedStandardHeaders(body)
        } as Record<string, string>
    });

    const chunks: string[] = [];
    let resolveFinished: () => void;
    const finished = new Promise<void>(resolve => {
        resolveFinished = resolve;
    });
    const res: FakeNodeResponse = {
        statusCode: 0,
        headers: undefined,
        writeHead(statusCode: number, headers?: Record<string, string | string[]>) {
            this.statusCode = statusCode;
            this.headers = headers;
            return this;
        },
        write(chunk: string | Uint8Array) {
            chunks.push(typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk));
            return true;
        },
        end(chunk?: string | Uint8Array) {
            if (chunk !== undefined) {
                this.write(chunk);
            }
            resolveFinished();
            return this;
        },
        on() {
            return this;
        }
    };

    return {
        req,
        res,
        body: async () => {
            await finished;
            return chunks.join('');
        }
    };
}

describe('response cookies', () => {
    it('passes each Set-Cookie field separately to Node', async () => {
        const cookies = ['first=one; Path=/; HttpOnly', 'second=two; Path=/; HttpOnly'];
        const response = new Response(null, { headers: cookies.map(cookie => ['set-cookie', cookie] as [string, string]) });
        const writeHead = vi.fn();
        const res: NodeServerResponseLike = { writeHead, on: vi.fn(), write: vi.fn(), end: vi.fn() };
        const req = Object.assign(Readable.from([]), { method: 'GET', url: '/', headers: { host: 'localhost' } });
        await toNodeHandler({ fetch: async () => response })(req, res);
        expect(writeHead).toHaveBeenCalledWith(200, { 'set-cookie': cookies });
    });
});
