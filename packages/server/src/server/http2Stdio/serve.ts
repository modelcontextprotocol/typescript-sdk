import type { ServerHttp2Session } from 'node:http2';
import http2 from 'node:http2';
import process from 'node:process';
import type { Readable, Writable } from 'node:stream';

import type { CreateMcpHandlerOptions, McpHttpHandler, McpServerFactory } from '../createMcpHandler';
import { createMcpHandler } from '../createMcpHandler';
import { LegacyPhase } from './legacyPhase';
import { acceptHttp2Session, PIPE_SERVER_SETTINGS } from './negotiate';
import { createPipeDuplex } from './pipe';
import { handleRequestStream } from './requestBridge';
import { FramingDemux } from './sniff';

/** The revision this transport introduces; never advertised by the stock entries. */
const HTTP2_STDIO_REVISION = '2027-03-30';

export type Http2StdioServerOptions = {
    /** Readable side to serve. Defaults to `process.stdin`. */
    stdin?: Readable;
    /** Writable side to serve. Defaults to `process.stdout`. */
    stdout?: Writable;
    /**
     * Revisions this endpoint serves, newest first. Defaults to `['2027-03-30']` (a 2027-only server).
     *
     * Listing a pre-`2027-03-30` revision makes the legacy newline-JSON leg serve those revisions instead of
     * rejecting them.
     */
    supportedVersions?: readonly string[];
    /** Deadline from the first preface byte to a complete, validated preface. Defaults to 10s. */
    prefaceTimeoutMs?: number;
    /** Bound on flushing in-flight legacy replies before the parser swap. Defaults to 2s. */
    flushTimeoutMs?: number;
    /** Passing options for the modern HTTP entry (`createMcpHandler`). */
    handler?: Omit<CreateMcpHandlerOptions, 'onerror' | 'modernVersions'>;
    /** Receives session, framing, and serving errors; reporting only. */
    onerror?: (error: Error) => void;
};

export type Http2StdioConnection = {
    /** The framing currently in force. `'legacy'` until the peer completes the preface. */
    readonly mode: 'legacy' | 'http2';
    /** Closes the served instance, the session, and the server. Idempotent. */
    close(): Promise<void>;
};

/**
 * Serve MCP over an inherited `stdin`/`stdout` pair, negotiating the framing on the wire.
 *
 * The first bytes decide the parser: a client preface means HTTP/2, anything else means legacy newline JSON
 * (SEP `Startup Negotiation`, "Server Startup"). The legacy leg keeps answering until the client completes the
 * preface, then hands every buffered byte to the HTTP/2 session — the switch is one-way on those pipes.
 */
export async function serveHttp2Stdio(factory: McpServerFactory, options: Http2StdioServerOptions = {}): Promise<Http2StdioConnection> {
    const stdin = options.stdin ?? process.stdin;
    const stdout = options.stdout ?? process.stdout;
    const supportedVersions = options.supportedVersions ?? [HTTP2_STDIO_REVISION];
    const prefaceTimeoutMs = options.prefaceTimeoutMs ?? 10_000;
    const demux = new FramingDemux(stdin);

    let session: ServerHttp2Session | undefined;
    let handler: McpHttpHandler | undefined;
    let closed = false;

    const phase = new LegacyPhase({
        demux,
        output: stdout,
        supportedVersions,
        factory,
        prefaceTimeoutMs,
        flushTimeoutMs: options.flushTimeoutMs,
        onerror: options.onerror
    });

    async function attachHttp2(prefix: Buffer): Promise<void> {
        const duplex = createPipeDuplex(stdin, stdout);
        // The preface and any coalesced frames belong to the session: they were read already, so push them back.
        if (prefix.length > 0) duplex.unshift(prefix);
        const server = http2.createServer({ settings: PIPE_SERVER_SETTINGS });
        handler = createMcpHandler(factory, {
            ...options.handler,
            modernVersions: supportedVersions.filter(version => version >= HTTP2_STDIO_REVISION),
            onerror: options.onerror
        });
        session = await acceptHttp2Session(server, duplex, { prefaceTimeoutMs });
        session.on('stream', (stream, headers) => {
            handleRequestStream(stream, headers, request => handler!.fetch(request));
        });
        session.on('error', error => options.onerror?.(error));
        server.on('sessionError', error => options.onerror?.(error));
    }

    const connection: Http2StdioConnection = {
        get mode() {
            return session === undefined ? 'legacy' : 'http2';
        },
        async close() {
            if (closed) return;
            closed = true;
            await phase.close();
            await handler?.close().catch(() => {});
            session?.close();
            demux.detach();
        }
    };

    const framing = await demux.nextFraming(prefaceTimeoutMs);
    if (framing === 'closed') return connection;
    if (framing === 'failed') {
        options.onerror?.(new Error(`The HTTP/2 client preface was not completed within ${prefaceTimeoutMs} ms.`));
        // SEP `Process Lifecycle and Failure Handling` / `Switching from Legacy STDIO to HTTP/2`: an invalid or
        // truncated preface ends the connection — the server closes `stdout` and exits.
        if (!stdout.writableEnded) stdout.end();
        return connection;
    }
    if (framing === 'http2') {
        await attachHttp2(demux.detach());
        return connection;
    }

    // Legacy traffic: answer it now, and switch in the background if the peer later sends the preface.
    void phase
        .run()
        .then(async outcome => {
            if (closed) return;
            if (outcome.kind === 'failed') {
                options.onerror?.(outcome.error);
                await phase.close().catch(() => {});
                if (!stdout.writableEnded) stdout.end();
                return;
            }
            if (outcome.kind !== 'switched') return;
            await attachHttp2(outcome.prefix);
        })
        .catch((error: unknown) => options.onerror?.(error instanceof Error ? error : new Error(String(error))));

    return connection;
}
