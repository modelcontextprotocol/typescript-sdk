/**
 * In-process wiring for the `http2Stdio` e2e arm.
 *
 * Production `Http2StdioClientTransport` spawns a child process, which cannot
 * carry the per-test `makeServer` closure the e2e matrix uses. This mirrors
 * the same pipe framing and HTTP/2 exchange over PassThrough streams: the
 * shipping server entry runs in-process, and the client side reuses the same
 * production protocol pieces without a spawn.
 */
import type { ClientHttp2Session } from 'node:http2';
import type { Readable, Writable } from 'node:stream';
import { PassThrough } from 'node:stream';

import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { JSONRPCMessage, Transport, TransportSendOptions } from '@modelcontextprotocol/core-internal';
import type { Http2StdioConnection } from '@modelcontextprotocol/server/http2Stdio';
import { serveHttp2Stdio } from '@modelcontextprotocol/server/http2Stdio';

import { createPipeFetch } from '../../../packages/client/src/client/http2Stdio/fetch';
import { PipeInbox } from '../../../packages/client/src/client/http2Stdio/inbox';
import { LegacyPipeTransport } from '../../../packages/client/src/client/http2Stdio/legacyPipe';
import { negotiateFraming, startHttp2Session } from '../../../packages/client/src/client/http2Stdio/negotiate';
import { createPipeDuplex, MCP_STDIO_ORIGIN } from '../../../packages/client/src/client/http2Stdio/pipe';

/** Revisions the e2e arm advertises, matching the production transport's default list. */
export const E2E_SUPPORTED_VERSIONS = ['2027-03-30', '2026-07-28', '2025-11-25'] as const;

export interface InProcessHttp2StdioPair {
    /** Resolves with the serving connection once the client's first bytes let startup finish. */
    server: Promise<Http2StdioConnection>;
    clientTransport: Transport;
    /** Close the transport, end both pipe directions, and await the server. */
    close(connection?: Http2StdioConnection): Promise<void>;
}

class InProcessHttp2StdioClientTransport implements Transport {
    onclose?: () => void;
    onerror?: (error: Error) => void;
    onmessage?: (<T extends JSONRPCMessage>(message: T) => void) | undefined;
    readonly hasPerRequestStream = true;

    private _inner?: StreamableHTTPClientTransport | LegacyPipeTransport;
    private _session?: ClientHttp2Session;
    private _closing = false;
    private _closed = false;

    constructor(
        private readonly _input: Readable,
        private readonly _output: Writable
    ) {}

    async start(): Promise<void> {
        const inbox = new PipeInbox(this._input);
        const verdict = await negotiateFraming({
            inbox,
            output: this._output,
            supportedVersions: E2E_SUPPORTED_VERSIONS,
            clientInfo: { name: 'e2e-http2-stdio-client', version: '1.0.0' }
        });
        if (verdict.kind === 'fail') throw verdict.error;

        let inner: StreamableHTTPClientTransport | LegacyPipeTransport;
        if (verdict.kind === 'http2') {
            const duplex = createPipeDuplex({ input: this._input, output: this._output });
            const remainder = inbox.detach();
            if (remainder.length > 0) duplex.unshift(remainder);
            const session = await startHttp2Session(duplex);
            this._session = session;
            session.on('error', error => this.onerror?.(error));
            session.once('close', () => {
                if (!this._closing) this._emitClose();
            });
            const http = new StreamableHTTPClientTransport(new URL(MCP_STDIO_ORIGIN), { fetch: createPipeFetch(session) });
            http.onmessage = message => this.onmessage?.(message);
            http.onerror = error => this.onerror?.(error);
            http.onclose = () => this._emitClose();
            inner = http;
        } else {
            const legacy = new LegacyPipeTransport(inbox, this._output);
            legacy.onmessage = message => this.onmessage?.(message);
            legacy.onerror = error => this.onerror?.(error);
            legacy.onclose = () => this._emitClose();
            inner = legacy;
        }

        this._inner = inner;
        await inner.start();
    }

    async send(message: JSONRPCMessage, options?: TransportSendOptions): Promise<void> {
        if (!this._inner) throw new Error('HTTP/2 stdio e2e transport is not connected.');
        if (this._inner instanceof LegacyPipeTransport) return this._inner.send(message);
        return this._inner.send(message, options);
    }

    setProtocolVersion(version: string): void {
        if (this._inner && !(this._inner instanceof LegacyPipeTransport)) this._inner.setProtocolVersion(version);
    }

    async close(): Promise<void> {
        this._closing = true;
        try {
            await this._inner?.close();
        } catch {
            // Closing a transport that already failed is not an error.
        }
        try {
            this._session?.close();
        } catch {
            // Already closed.
        }
        if (!this._output.writableEnded) this._output.end();
        this._emitClose();
    }

    private _emitClose(): void {
        if (this._closed) return;
        this._closed = true;
        this.onclose?.();
    }
}

export function startInProcessHttp2Stdio(makeServer: Parameters<typeof serveHttp2Stdio>[0]): InProcessHttp2StdioPair {
    const clientToServer = new PassThrough();
    const serverToClient = new PassThrough();
    const server = serveHttp2Stdio(makeServer, {
        stdin: clientToServer,
        stdout: serverToClient,
        supportedVersions: E2E_SUPPORTED_VERSIONS,
        handler: { keepAliveMs: 0 }
    });
    // The connection promise awaits the client's first bytes; surface no unhandled
    // rejection if startup fails before the caller awaits it.
    void server.catch(() => {});
    const clientTransport = new InProcessHttp2StdioClientTransport(serverToClient, clientToServer);

    return {
        server,
        clientTransport,
        async close(connection?: Http2StdioConnection) {
            await clientTransport.close().catch(() => {});
            if (connection) await connection.close().catch(() => {});
            if (!clientToServer.writableEnded) clientToServer.end();
            if (!serverToClient.writableEnded) serverToClient.end();
            if (connection === undefined) await server.catch(() => {});
        }
    };
}
