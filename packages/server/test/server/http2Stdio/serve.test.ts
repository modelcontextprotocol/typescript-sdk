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

function envelope(id: number, method: string, params: Record<string, unknown>): Record<string, unknown> {
    return {
        jsonrpc: '2.0',
        id,
        method,
        params: {
            ...params,
            _meta: {
                'io.modelcontextprotocol/protocolVersion': MODERN_REVISION,
                'io.modelcontextprotocol/clientCapabilities': {},
                'io.modelcontextprotocol/clientInfo': { name: 'referee', version: '1.0.0' }
            }
        }
    };
}

function toolCall(
    session: http2.ClientHttp2Session,
    name: string,
    args: Record<string, unknown>
): Promise<{ status: number; reply?: unknown }> {
    return new Promise((resolve, reject) => {
        const request = session.request({
            ':method': 'POST',
            ':scheme': 'http',
            ':authority': 'mcp.stdio.invalid',
            ':path': '/',
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            'mcp-protocol-version': MODERN_REVISION,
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
        request.end(JSON.stringify(envelope(1, 'tools/call', { name, arguments: args })));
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
    });

    it('answers server/discover over legacy framing, then switches on the same pipes', async () => {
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

        const discover = JSON.parse(await harness.lines.next());
        expect(discover.result.supportedVersions).toContain(MODERN_REVISION);
        expect(harness.capture().includes(HTTP2_CLIENT_PREFACE)).toBe(false);

        const legacyMark = harness.mark();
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
        const harness = createHarness(factory, { supportedVersions: [MODERN_REVISION, BOOTSTRAP_REVISION] });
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
});
