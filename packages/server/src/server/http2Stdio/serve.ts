import type { ServerHttp2Session } from 'node:http2';
import http2 from 'node:http2';
import process from 'node:process';
import type { Readable, Writable } from 'node:stream';

import type { CreateMcpHandlerOptions, McpServerFactory } from '../createMcpHandler';
import { createMcpHandler } from '../createMcpHandler';
import { acceptHttp2Session, PIPE_SERVER_SETTINGS } from './negotiate';
import { createPipeDuplex } from './pipe';
import { handleRequestStream } from './requestBridge';

export type Http2StdioServerOptions = {
    /** Readable side to serve. Defaults to `process.stdin`. */
    stdin?: Readable;
    /** Writable side to serve. Defaults to `process.stdout`. */
    stdout?: Writable;
    /** Deadline for the client's HTTP/2 preface, in milliseconds. Defaults to 10s. */
    prefaceTimeoutMs?: number;
    /** Passing options for the modern HTTP entry (`createMcpHandler`). */
    handler?: Omit<CreateMcpHandlerOptions, 'onerror'>;
    /** Receives session and serving errors; reporting only. */
    onerror?: (error: Error) => void;
};

export type Http2StdioConnection = {
    readonly session: ServerHttp2Session;
    /** Closes the modern handler, the session, and the server. */
    close(): Promise<void>;
};

/**
 * Serve MCP over cleartext HTTP/2 on a process's inherited `stdin`/`stdout`.
 *
 * The stock `createMcpHandler` entry keeps every HTTP semantic: era classification, header validation, the status
 * ladder, SSE framing, sessions, and cancellation via `request.signal`. This function only owns the pipes, the
 * HTTP/2 session, and the per-stream `Request`/`Response` bridge (Project PRD, D1).
 */
export async function serveHttp2Stdio(factory: McpServerFactory, options: Http2StdioServerOptions = {}): Promise<Http2StdioConnection> {
    const stdin = options.stdin ?? process.stdin;
    const stdout = options.stdout ?? process.stdout;

    const server = http2.createServer({ settings: PIPE_SERVER_SETTINGS });
    const handler = createMcpHandler(factory, { ...options.handler, onerror: options.onerror });
    const duplex = createPipeDuplex(stdin, stdout);
    const session = await acceptHttp2Session(server, duplex, { prefaceTimeoutMs: options.prefaceTimeoutMs });

    session.on('stream', (stream, headers) => {
        handleRequestStream(stream, headers, request => handler.fetch(request));
    });
    session.on('error', error => options.onerror?.(error));
    server.on('sessionError', error => options.onerror?.(error));

    let closed = false;
    return {
        session,
        async close() {
            if (closed) return;
            closed = true;
            await handler.close();
            session.close();
            server.close();
            duplex.end();
        }
    };
}
