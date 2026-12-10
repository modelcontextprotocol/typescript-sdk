import http2 from 'node:http2';
import { Duplex, PassThrough } from 'node:stream';

import { afterEach, describe, expect, it } from 'vitest';
import * as z from 'zod/v4';

import { serveHttp2Stdio } from '../../../src/http2Stdio';
import { McpServer } from '../../../src/server/mcp';

const MODERN_REVISION = '2026-07-28';

type Referee = {
    session: http2.ClientHttp2Session;
    stdout: Buffer[];
    /** EOF on the server's stdin. */
    endStdin(): void;
    close(): Promise<void>;
};

/** The socket-shaped duplex `node:http2` needs, over the two pipe ends the referee holds. */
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

async function startServer(factory: () => McpServer): Promise<Referee> {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const captured: Buffer[] = [];
    stdout.on('data', chunk => captured.push(chunk));

    const serving = serveHttp2Stdio(factory, { stdin, stdout });
    const session = http2.connect('http://mcp.stdio.invalid', {
        createConnection: () => duplexOver(stdout, stdin),
        settings: { enablePush: false }
    });
    await new Promise<void>((resolve, reject) => {
        session.once('remoteSettings', () => resolve());
        session.once('error', reject);
    });
    const connection = await serving;

    return {
        session,
        stdout: captured,
        endStdin: () => stdin.end(),
        async close() {
            await connection.close();
            session.close();
        }
    };
}

/** POST one JSON-RPC message and resolve with the HTTP status plus the last JSON-RPC payload (JSON or SSE body). */
function post(
    session: http2.ClientHttp2Session,
    message: Record<string, unknown>,
    headers: Record<string, string> = {}
): Promise<{ status: number; reply?: unknown }> {
    return new Promise((resolve, reject) => {
        const request = session.request({
            ':method': 'POST',
            ':scheme': 'http',
            ':authority': 'mcp.stdio.invalid',
            ':path': '/',
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            ...headers
        });
        let status = 0;
        let text = '';
        request.on('response', responseHeaders => {
            status = Number(responseHeaders[':status']);
        });
        request.on('data', chunk => (text += chunk));
        request.on('end', () => {
            const events = text
                .split('\n')
                .filter(line => line.startsWith('data:'))
                .map(line => line.slice(5).trim());
            const candidate = events.length > 0 ? events.at(-1)! : text;
            if (candidate.length === 0) return resolve({ status });
            try {
                resolve({ status, reply: JSON.parse(candidate) });
            } catch {
                resolve({ status });
            }
        });
        request.on('error', reject);
        request.end(JSON.stringify(message));
    });
}

function envelope(method: string, params: Record<string, unknown>): Record<string, unknown> {
    return {
        jsonrpc: '2.0',
        id: 1,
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

function standardHeaders(name: string): Record<string, string> {
    return { 'mcp-protocol-version': MODERN_REVISION, 'mcp-method': 'tools/call', 'mcp-name': name };
}

/** The first content text of a `tools/call` reply, without trusting the shape at the type level. */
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

function factory(overrides: { onParkStarted?: () => void; onParkAborted?: () => void } = {}): () => McpServer {
    return () => {
        const server = new McpServer({ name: 'http2-stdio-test', version: '1.0.0' });
        server.registerTool('echo', { inputSchema: z.object({ text: z.string() }) }, async ({ text }) => ({
            content: [{ type: 'text', text }]
        }));
        server.registerTool('park', { inputSchema: z.object({}) }, async (_args, ctx) => {
            overrides.onParkStarted?.();
            await new Promise<void>(resolve => {
                if (ctx.mcpReq.signal.aborted) return resolve();
                ctx.mcpReq.signal.addEventListener('abort', () => resolve(), { once: true });
            });
            overrides.onParkAborted?.();
            return { content: [{ type: 'text', text: 'aborted' }] };
        });
        return server;
    };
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

describe('serveHttp2Stdio', () => {
    const open: Referee[] = [];
    afterEach(async () => {
        await Promise.all(open.splice(0).map(async referee => referee.close()));
    });

    it('serves a tool call and writes only HTTP/2 frames to stdout', async () => {
        const referee = await startServer(factory());
        open.push(referee);

        const { status, reply } = await post(
            referee.session,
            envelope('tools/call', { name: 'echo', arguments: { text: 'hi' } }),
            standardHeaders('echo')
        );

        expect(status).toBe(200);
        expect(resultText(reply)).toBe('hi');

        const bytes = Buffer.concat(referee.stdout);
        const walked = walkFrames(bytes);
        expect(walked.trailing).toBe(0);
        expect(walked.frames[0]).toEqual({ type: 4, streamId: 0 });
        expect(bytes.subarray(0, 24).toString('utf8')).not.toContain('{');
    });

    it('aborts the handler on RST_STREAM(CANCEL) and keeps serving', async () => {
        let started!: () => void;
        let aborted!: () => void;
        const startedPromise = new Promise<void>(resolve => (started = resolve));
        const abortedPromise = new Promise<void>(resolve => (aborted = resolve));
        const referee = await startServer(factory({ onParkStarted: () => started(), onParkAborted: () => aborted() }));
        open.push(referee);

        const request = referee.session.request({
            ':method': 'POST',
            ':scheme': 'http',
            ':authority': 'mcp.stdio.invalid',
            ':path': '/',
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            ...standardHeaders('park')
        });
        request.on('error', () => {});
        request.end(JSON.stringify(envelope('tools/call', { name: 'park', arguments: {} })));

        await startedPromise;
        request.close(http2.constants.NGHTTP2_CANCEL);
        await abortedPromise;

        const after = await post(
            referee.session,
            envelope('tools/call', { name: 'echo', arguments: { text: 'after' } }),
            standardHeaders('echo')
        );
        expect(after.status).toBe(200);
        expect(resultText(after.reply)).toBe('after');
    });

    it('ends the session when stdin closes', async () => {
        const referee = await startServer(factory());
        open.push(referee);
        const closed = new Promise<void>(resolve => referee.session.once('close', () => resolve()));
        referee.endStdin();
        await closed;
    });

    it('fails the session when the peer sends non-preface bytes', async () => {
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        let reported: Error | undefined;
        const connection = await serveHttp2Stdio(factory(), { stdin, stdout, onerror: error => (reported = error) });

        const closed = new Promise<void>(resolve => connection.session.once('close', () => resolve()));
        stdin.write('{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
        await closed;

        expect(reported).toBeDefined();
        await connection.close();
    });
});
