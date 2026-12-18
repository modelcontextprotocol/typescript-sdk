import { once } from 'node:events';
import http2 from 'node:http2';
import { Duplex, PassThrough } from 'node:stream';

import { afterEach, describe, expect, it } from 'vitest';
import * as z from 'zod/v4';

import { serveHttp2Stdio } from '../../../src/http2Stdio';
import { HTTP2_CLIENT_PREFACE } from '../../../src/server/http2Stdio/sniff';
import { McpServer } from '../../../src/server/mcp';

const MODERN_REVISION = '2027-03-30';
const BOOTSTRAP_REVISION = '2026-07-28';

type Harness = {
    stdin: PassThrough;
    stdout: PassThrough;
    lines: LineQueue;
    capture: () => Buffer;
    serving: ReturnType<typeof serveHttp2Stdio>;
    /** Bytes captured so far. */
    mark(): number;
    bytesSince(mark: number): Buffer;
};

/** A persistent LF-delimited reader; it never consumes, so the h2 duplex can share the same stream. */
type LineQueue = { next(timeoutMs?: number): Promise<string> };

function createLineQueue(stream: PassThrough): LineQueue {
    let buffered = '';
    const waiters: Array<{ resolve: (line: string) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }> = [];
    stream.on('data', (chunk: Buffer) => {
        buffered += chunk.toString('utf8');
        while (waiters.length > 0) {
            const index = buffered.indexOf('\n');
            if (index === -1) return;
            const line = buffered.slice(0, index);
            buffered = buffered.slice(index + 1);
            const waiter = waiters.shift()!;
            clearTimeout(waiter.timer);
            waiter.resolve(line);
        }
    });
    return {
        next(timeoutMs = 2000) {
            const index = buffered.indexOf('\n');
            if (index !== -1) {
                const line = buffered.slice(0, index);
                buffered = buffered.slice(index + 1);
                return Promise.resolve(line);
            }
            return new Promise<string>((resolve, reject) => {
                const timer = setTimeout(() => {
                    const position = waiters.findIndex(waiter => waiter.timer === timer);
                    if (position !== -1) waiters.splice(position, 1);
                    reject(new Error('no legacy line within the deadline'));
                }, timeoutMs);
                waiters.push({ resolve, reject, timer });
            });
        }
    };
}

function createHarness(factory: () => McpServer, options: Parameters<typeof serveHttp2Stdio>[1] = {}): Harness {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const chunks: Buffer[] = [];
    stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    const lines = createLineQueue(stdout);
    const serving = serveHttp2Stdio(factory, { stdin, stdout, ...options });
    return {
        stdin,
        stdout,
        lines,
        capture: () => Buffer.concat(chunks),
        serving,
        mark: () => chunks.reduce((total, chunk) => total + chunk.length, 0),
        bytesSince: (mark: number) => {
            const all = Buffer.concat(chunks);
            return all.subarray(mark);
        }
    };
}

function duplexOver(input: PassThrough, output: PassThrough): Duplex {
    const duplex = new Duplex({
        read() {
            input.resume();
        },
        write(chunk: Buffer, _encoding, callback) {
            output.write(chunk, callback);
        },
        final(callback) {
            output.end(callback);
        }
    });
    input.on('data', chunk => {
        if (!duplex.push(chunk)) input.pause();
    });
    input.once('end', () => duplex.push(null));
    return Object.assign(duplex, { connecting: false, setNoDelay: () => {}, ref: () => {}, unref: () => {} });
}

function connectHttp2(harness: Harness): http2.ClientHttp2Session {
    return http2.connect('http://mcp.stdio.invalid', {
        createConnection: () => duplexOver(harness.stdout, harness.stdin),
        settings: { enablePush: false }
    });
}

function envelope(id: number, method: string, params: Record<string, unknown>, protocolVersion = MODERN_REVISION): Record<string, unknown> {
    return {
        jsonrpc: '2.0',
        id,
        method,
        params: {
            ...params,
            _meta: {
                'io.modelcontextprotocol/protocolVersion': protocolVersion,
                'io.modelcontextprotocol/clientCapabilities': {},
                'io.modelcontextprotocol/clientInfo': { name: 'referee', version: '1.0.0' }
            }
        }
    };
}

function toolCall(
    session: http2.ClientHttp2Session,
    name: string,
    args: Record<string, unknown>,
    protocolVersion = MODERN_REVISION
): Promise<{ status: number; reply?: unknown }> {
    return new Promise((resolve, reject) => {
        const request = session.request({
            ':method': 'POST',
            ':scheme': 'http',
            ':authority': 'mcp.stdio.invalid',
            ':path': '/',
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            'mcp-protocol-version': protocolVersion,
            'mcp-method': 'tools/call',
            'mcp-name': name
        });
        let status = 0;
        let text = '';
        request.on('response', headers => (status = Number(headers[':status'])));
        request.on('data', chunk => (text += chunk));
        request.on('end', () => {
            const events = text
                .split('\n')
                .filter(line => line.startsWith('data:'))
                .map(line => line.slice(5).trim());
            const candidate = events.length > 0 ? events.at(-1)! : text;
            try {
                resolve({ status, reply: candidate.length > 0 ? JSON.parse(candidate) : undefined });
            } catch {
                resolve({ status });
            }
        });
        request.on('error', reject);
        request.end(JSON.stringify(envelope(1, 'tools/call', { name, arguments: args }, protocolVersion)));
    });
}

function requestPost(
    session: http2.ClientHttp2Session,
    method: string,
    body: Record<string, unknown>,
    headers: Record<string, string> = {}
): Promise<{ status: number; text: string; reply?: unknown }> {
    return new Promise((resolve, reject) => {
        const request = session.request({
            ':method': 'POST',
            ':scheme': 'http',
            ':authority': 'mcp.stdio.invalid',
            ':path': '/',
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            'mcp-protocol-version': MODERN_REVISION,
            'mcp-method': method,
            ...headers
        });
        let status = 0;
        let text = '';
        request.on('response', headers => (status = Number(headers[':status'])));
        request.on('data', chunk => (text += chunk));
        request.on('end', () => {
            try {
                resolve({ status, text, reply: text.length > 0 ? JSON.parse(text) : undefined });
            } catch {
                resolve({ status, text });
            }
        });
        request.on('error', reject);
        request.end(JSON.stringify(body));
    });
}

function rawRequest(
    session: http2.ClientHttp2Session,
    headers: http2.OutgoingHttpHeaders,
    body = ''
): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
        const request = session.request(headers);
        let status = 0;
        let text = '';
        request.on('response', responseHeaders => (status = Number(responseHeaders[':status'])));
        request.on('data', chunk => (text += chunk));
        request.on('end', () => resolve({ status, body: text }));
        request.on('error', reject);
        if (!request.writableEnded) request.end(body);
    });
}

function resultText(reply: unknown): string | undefined {
    if (typeof reply !== 'object' || reply === null || !('result' in reply)) return undefined;
    const { result } = reply;
    if (typeof result !== 'object' || result === null || !('content' in result)) return undefined;
    const { content } = result;
    if (!Array.isArray(content) || content.length === 0) return undefined;
    const [first] = content;
    if (typeof first !== 'object' || first === null || !('text' in first)) return undefined;
    return typeof first.text === 'string' ? first.text : undefined;
}

function walkFrames(buffer: Buffer): { frames: Array<{ type: number; streamId: number }>; trailing: number } {
    const frames: Array<{ type: number; streamId: number }> = [];
    let offset = 0;
    while (offset + 9 <= buffer.length) {
        const length = buffer.readUIntBE(offset, 3);
        if (offset + 9 + length > buffer.length) return { frames, trailing: buffer.length - offset };
        frames.push({ type: buffer.readUInt8(offset + 3), streamId: buffer.readUInt32BE(offset + 5) & 0x7f_ff_ff_ff });
        offset += 9 + length;
    }
    return { frames, trailing: buffer.length - offset };
}

function serverSettings(buffer: Buffer): Map<number, number> {
    let offset = 0;
    while (offset + 9 <= buffer.length) {
        const length = buffer.readUIntBE(offset, 3);
        const type = buffer.readUInt8(offset + 3);
        const flags = buffer.readUInt8(offset + 4);
        const streamId = buffer.readUInt32BE(offset + 5) & 0x7f_ff_ff_ff;
        const payloadStart = offset + 9;
        if (payloadStart + length > buffer.length) break;
        if (type === 4 && streamId === 0 && (flags & 0x1) === 0) {
            const settings = new Map<number, number>();
            for (let cursor = payloadStart; cursor + 6 <= payloadStart + length; cursor += 6) {
                settings.set(buffer.readUInt16BE(cursor), buffer.readUInt32BE(cursor + 2));
            }
            return settings;
        }
        offset = payloadStart + length;
    }
    throw new Error('no non-ACK SETTINGS frame in server output');
}

function factory(): McpServer {
    const server = new McpServer({ name: 'http2-stdio-test', version: '1.0.0' });
    server.registerTool('echo', { inputSchema: z.object({ text: z.string() }) }, async ({ text }) => ({
        content: [{ type: 'text', text }]
    }));
    return server;
}

describe('serveHttp2Stdio framing negotiation', () => {
    const open: Array<{ close(): Promise<void> }> = [];
    afterEach(async () => {
        await Promise.all(open.splice(0).map(async handle => handle.close().catch(() => {})));
    });

    async function startHttp2(harness: Harness) {
        const session = connectHttp2(harness);
        const connection = await harness.serving;
        open.push(
            { close: () => connection.close() },
            {
                async close() {
                    session.close();
                }
            }
        );
        await new Promise<void>((resolve, reject) => {
            session.once('remoteSettings', () => resolve());
            session.once('error', reject);
        });
        return { session, connection };
    }

    it('accepts the client preface at byte zero (2027-only server)', async () => {
        const harness = createHarness(factory);
        const session = connectHttp2(harness);
        const connection = await harness.serving;
        open.push(
            { close: () => connection.close() },
            {
                async close() {
                    session.close();
                }
            }
        );

        const { status, reply } = await toolCall(session, 'echo', { text: 'hello' });
        expect(connection.mode).toBe('http2');
        expect(status).toBe(200);
        expect(resultText(reply)).toBe('hello');

        const settings = serverSettings(harness.capture());
        expect(settings.get(2)).toBe(0);
        expect(settings.get(3)).toBeGreaterThanOrEqual(100);
        const frames = walkFrames(harness.capture()).frames;
        expect(frames.some(frame => frame.type === 5)).toBe(false);
        expect(frames.some(frame => frame.streamId !== 0 && frame.streamId % 2 === 0)).toBe(false);
    });

    it('answers server/discover on a multi-version server, then switches on the same pipes', async () => {
        const harness = createHarness(factory, { supportedVersions: [MODERN_REVISION, BOOTSTRAP_REVISION] });
        harness.stdin.write(
            `${JSON.stringify({
                jsonrpc: '2.0',
                id: 'discover-1',
                method: 'server/discover',
                params: {
                    _meta: {
                        'io.modelcontextprotocol/protocolVersion': BOOTSTRAP_REVISION,
                        'io.modelcontextprotocol/clientCapabilities': {}
                    }
                }
            })}\n`
        );

        const discover = JSON.parse(await harness.lines.next());
        expect(discover.result.supportedVersions).toContain(MODERN_REVISION);
        expect(discover.result.supportedVersions).toContain(BOOTSTRAP_REVISION);
        expect(harness.capture().includes(HTTP2_CLIENT_PREFACE)).toBe(false);

        const legacyMark = harness.mark();
        expect(harness.bytesSince(0)[legacyMark - 1]).toBe(0x0a);
        const session = connectHttp2(harness);
        const connection = await harness.serving;
        open.push(
            { close: () => connection.close() },
            {
                async close() {
                    session.close();
                }
            }
        );
        await new Promise<void>((resolve, reject) => {
            session.once('remoteSettings', () => resolve());
            session.once('error', reject);
        });

        expect(connection.mode).toBe('http2');
        const frames = walkFrames(harness.bytesSince(legacyMark));
        expect(frames.frames[0]).toEqual({ type: 4, streamId: 0 });
        expect(Buffer.from(discover.result.supportedVersions.join(',')).includes('{')).toBe(false);

        const { status } = await toolCall(session, 'echo', { text: 'after switch' });
        expect(status).toBe(200);
    });

    it('serves a listed 2026 modern revision over HTTP/2', async () => {
        const harness = createHarness(factory, { supportedVersions: [MODERN_REVISION, BOOTSTRAP_REVISION] });
        const { session } = await startHttp2(harness);

        const { status, reply } = await toolCall(session, 'echo', { text: '2026 over h2' }, BOOTSTRAP_REVISION);
        expect(status).toBe(200);
        expect(resultText(reply)).toBe('2026 over h2');
    });

    it('rejects server/discover on a 2027-only server with -32022 and accepts the post--32022 preface', async () => {
        const harness = createHarness(factory);
        harness.stdin.write(
            `${JSON.stringify({
                jsonrpc: '2.0',
                id: 'discover-1',
                method: 'server/discover',
                params: {
                    _meta: {
                        'io.modelcontextprotocol/protocolVersion': BOOTSTRAP_REVISION,
                        'io.modelcontextprotocol/clientCapabilities': {}
                    }
                }
            })}\n`
        );

        const reply = JSON.parse(await harness.lines.next());
        expect(reply.id).toBe('discover-1');
        expect(reply.error.code).toBe(-32_022);
        expect(reply.error.data.supported).toEqual([MODERN_REVISION]);
        expect(walkFrames(harness.capture()).frames).toHaveLength(0);

        const session = connectHttp2(harness);
        const connection = await harness.serving;
        open.push(
            { close: () => connection.close() },
            {
                async close() {
                    session.close();
                }
            }
        );
        await new Promise<void>((resolve, reject) => {
            session.once('remoteSettings', () => resolve());
            session.once('error', reject);
        });

        expect(connection.mode).toBe('http2');
        const { status } = await toolCall(session, 'echo', { text: 'post-32022' });
        expect(status).toBe(200);
    });

    it('rejects non-bootstrap legacy requests on a 2027-only server with -32022 and does not switch', async () => {
        const harness = createHarness(factory);
        harness.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'initialize', params: {} })}\n`);

        const reply = JSON.parse(await harness.lines.next());
        expect(reply.id).toBe(7);
        expect(reply.error.code).toBe(-32_022);
        expect(reply.error.data.supported).toEqual([MODERN_REVISION]);
        // No SETTINGS frame and no preface: the server stayed on legacy framing.
        expect(walkFrames(harness.capture()).frames).toHaveLength(0);
        const connection = await harness.serving;
        open.push({ close: () => connection.close() });
        expect(connection.mode).toBe('legacy');
    });

    it('serves legacy traffic when a pre-2027 revision is configured', async () => {
        const harness = createHarness(factory, {
            supportedVersions: [MODERN_REVISION, BOOTSTRAP_REVISION, '2025-11-25']
        });
        harness.stdin.write(
            `${JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method: 'initialize',
                params: {
                    protocolVersion: '2025-11-25',
                    capabilities: {},
                    clientInfo: { name: 'legacy-client', version: '1.0.0' }
                }
            })}\n`
        );

        const reply = JSON.parse(await harness.lines.next());
        expect(reply.id).toBe(1);
        expect(reply.error).toBeUndefined();
        expect(reply.result.protocolVersion).toBe('2025-11-25');

        const connection = await harness.serving;
        open.push({ close: () => connection.close() });
        expect(connection.mode).toBe('legacy');
    });

    it('rejects legacy initialize with -32022 when 2025-11-25 is not configured', async () => {
        const harness = createHarness(factory, { supportedVersions: [MODERN_REVISION, BOOTSTRAP_REVISION] });
        harness.stdin.write(
            `${JSON.stringify({
                jsonrpc: '2.0',
                id: 11,
                method: 'initialize',
                params: {
                    protocolVersion: '2025-11-25',
                    capabilities: {},
                    clientInfo: { name: 'legacy-client', version: '1.0.0' }
                }
            })}\n`
        );

        const reply = JSON.parse(await harness.lines.next());
        expect(reply.id).toBe(11);
        expect(reply.error.code).toBe(-32_022);
        expect(reply.error.data.supported).toEqual([MODERN_REVISION, BOOTSTRAP_REVISION]);
        const connection = await harness.serving;
        open.push({ close: () => connection.close() });
        expect(connection.mode).toBe('legacy');
    });

    it('rejects a preface after a second legacy JSON-RPC message and stays legacy', async () => {
        const errors: Error[] = [];
        const harness = createHarness(factory, { onerror: error => errors.push(error) });

        harness.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
        expect(JSON.parse(await harness.lines.next()).error.code).toBe(-32_022);
        harness.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'initialize', params: {} })}\n`);
        expect(JSON.parse(await harness.lines.next()).error.code).toBe(-32_022);

        const finished = once(harness.stdout, 'finish');
        harness.stdin.write(HTTP2_CLIENT_PREFACE);
        await finished;

        const connection = await harness.serving;
        open.push({ close: () => connection.close() });
        expect(connection.mode).toBe('legacy');
        expect(walkFrames(harness.capture()).frames).toHaveLength(0);
        expect(errors.some(error => /second legacy/i.test(error.message))).toBe(true);
    });

    it('closes stdout when a startup preface is truncated', async () => {
        const errors: Error[] = [];
        const harness = createHarness(factory, { prefaceTimeoutMs: 30, onerror: error => errors.push(error) });
        const finished = once(harness.stdout, 'finish');
        harness.stdin.write('PRI * HTTP/2.0\r\n');
        await finished;

        const connection = await harness.serving;
        open.push({ close: () => connection.close() });
        expect(connection.mode).toBe('legacy');
        expect(errors.length).toBeGreaterThan(0);
    });

    it('fails a JSON-RPC payload error only on its stream and keeps the connection usable', async () => {
        const harness = createHarness(factory);
        const session = connectHttp2(harness);
        const connection = await harness.serving;
        open.push(
            { close: () => connection.close() },
            {
                async close() {
                    session.close();
                }
            }
        );
        await new Promise<void>((resolve, reject) => {
            session.once('remoteSettings', () => resolve());
            session.once('error', reject);
        });

        // A mismatched `mcp-name` header is a JSON-RPC payload error on this exchange, not a framing error.
        const bad = await requestPost(session, 'tools/call', envelope(5, 'tools/call', { name: 'echo', arguments: { text: 'x' } }), {
            'mcp-name': 'different'
        });
        expect(bad.status).toBe(400);
        expect(bad.reply).toMatchObject({ error: { code: -32_020 } });

        const next = await toolCall(session, 'echo', { text: 'still here' });
        expect(next.status).toBe(200);
        expect(resultText(next.reply)).toBe('still here');
    });

    it('rejects legacy notifications/cancelled over HTTP/2', async () => {
        const harness = createHarness(factory);
        const session = connectHttp2(harness);
        const connection = await harness.serving;
        open.push(
            { close: () => connection.close() },
            {
                async close() {
                    session.close();
                }
            }
        );
        await new Promise<void>((resolve, reject) => {
            session.once('remoteSettings', () => resolve());
            session.once('error', reject);
        });

        const { status, reply } = await requestPost(session, 'notifications/cancelled', {
            jsonrpc: '2.0',
            method: 'notifications/cancelled',
            params: {
                requestId: 1,
                reason: 'legacy',
                _meta: { 'io.modelcontextprotocol/protocolVersion': MODERN_REVISION }
            }
        });
        expect(status).toBe(404);
        const error = reply !== null && typeof reply === 'object' && 'error' in reply ? reply.error : undefined;
        expect(error !== null && typeof error === 'object' && 'code' in error ? error.code : undefined).toBe(-32_601);

        const next = await toolCall(session, 'echo', { text: 'after rejection' });
        expect(next.status).toBe(200);
        expect(resultText(next.reply)).toBe('after rejection');
    });

    it('completes a short request while another request is still in flight', async () => {
        let started!: () => void;
        const startedPromise = new Promise<void>(resolve => {
            started = resolve;
        });
        let release!: () => void;
        const releasePromise = new Promise<void>(resolve => {
            release = resolve;
        });
        const concurrentFactory = () => {
            const server = new McpServer({ name: 'http2-stdio-test', version: '1.0.0' });
            server.registerTool('echo', { inputSchema: z.object({ text: z.string() }) }, async ({ text }) => ({
                content: [{ type: 'text', text }]
            }));
            server.registerTool('gate', { inputSchema: z.object({}) }, async () => {
                started();
                await releasePromise;
                return { content: [{ type: 'text', text: 'released' }] };
            });
            return server;
        };

        const harness = createHarness(concurrentFactory);
        const session = connectHttp2(harness);
        const connection = await harness.serving;
        open.push(
            { close: () => connection.close() },
            {
                async close() {
                    session.close();
                }
            }
        );
        await new Promise<void>((resolve, reject) => {
            session.once('remoteSettings', () => resolve());
            session.once('error', reject);
        });

        const inFlight = toolCall(session, 'gate', {});
        await startedPromise;

        const fast = await toolCall(session, 'echo', { text: 'fast' });
        expect(fast.status).toBe(200);
        expect(resultText(fast.reply)).toBe('fast');

        release();
        const gated = await inFlight;
        expect(gated.status).toBe(200);
        expect(resultText(gated.reply)).toBe('released');
    });

    it('rejects a non-POST request with a body-less 405', async () => {
        const { session } = await startHttp2(createHarness(factory));
        const { status, body } = await rawRequest(session, {
            ':method': 'GET',
            ':scheme': 'http',
            ':authority': 'mcp.stdio.invalid',
            ':path': '/'
        });
        expect(status).toBe(405);
        expect(body).toBe('');
    });

    it('rejects a non-root path with a body-less 404', async () => {
        const { session } = await startHttp2(createHarness(factory));
        const { status, body } = await rawRequest(session, {
            ':method': 'POST',
            ':scheme': 'http',
            ':authority': 'mcp.stdio.invalid',
            ':path': '/other'
        });
        expect(status).toBe(404);
        expect(body).toBe('');
    });

    it('rejects an unexpected scheme or host with a body-less 400', async () => {
        const { session } = await startHttp2(createHarness(factory));
        const badProblem = await rawRequest(session, {
            ':method': 'POST',
            ':scheme': 'https',
            ':authority': 'mcp.stdio.invalid',
            ':path': '/'
        });
        expect(badProblem.status).toBe(400);
        expect(badProblem.body).toBe('');

        const badHost = await rawRequest(session, {
            ':method': 'POST',
            ':scheme': 'http',
            ':authority': 'example.com',
            ':path': '/'
        });
        expect(badHost.status).toBe(400);
        expect(badHost.body).toBe('');
    });

    it('serves the annotated tools/call example over HTTP/2', async () => {
        const { session } = await startHttp2(createHarness(factory));
        const { status, body } = await rawRequest(
            session,
            {
                ':method': 'POST',
                ':scheme': 'http',
                ':authority': 'mcp.stdio.invalid',
                ':path': '/',
                'content-type': 'application/json',
                accept: 'application/json, text/event-stream',
                'mcp-protocol-version': MODERN_REVISION,
                'mcp-method': 'tools/call',
                'mcp-name': 'echo'
            },
            JSON.stringify({
                jsonrpc: '2.0',
                id: 42,
                method: 'tools/call',
                params: {
                    name: 'echo',
                    arguments: { text: '52F and cloudy' },
                    _meta: {
                        'io.modelcontextprotocol/protocolVersion': MODERN_REVISION,
                        'io.modelcontextprotocol/clientCapabilities': {}
                    }
                }
            })
        );

        expect(status).toBe(200);
        const candidate = body.includes('data:')
            ? body
                  .split('\n')
                  .findLast(line => line.startsWith('data:'))!
                  .slice(5)
                  .trim()
            : body;
        const reply = JSON.parse(candidate) as { id?: number; result?: { content?: Array<{ text?: string }> } };
        expect(reply.id).toBe(42);
        expect(reply.result?.content?.[0]?.text).toBe('52F and cloudy');
    });
});
