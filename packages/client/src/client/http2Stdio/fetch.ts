import { STATUS_CODES } from 'node:http';
import type { ClientHttp2Session, IncomingHttpHeaders } from 'node:http2';
import http2 from 'node:http2';
import { Readable } from 'node:stream';

import type { FetchLike } from '@modelcontextprotocol/core-internal';
import { normalizeHeaders, SdkError, SdkErrorCode } from '@modelcontextprotocol/core-internal';

import { MCP_STDIO_ORIGIN } from './pipe';

const AUTHORITY = new URL(MCP_STDIO_ORIGIN).host;

/** Connection-specific header fields are forbidden on HTTP/2 (RFC 9113 §8.2.2). */
const FORBIDDEN_REQUEST_HEADERS: Readonly<Record<string, true>> = {
    connection: true,
    host: true,
    'keep-alive': true,
    'proxy-connection': true,
    'transfer-encoding': true,
    upgrade: true
};

/**
 * Build the `FetchLike` that carries one request per client-opened HTTP/2 stream over the pipes.
 *
 * Every HTTP semantic stays upstream of this function: the caller (the stock `StreamableHTTPClientTransport`)
 * owns headers, content types, SSE parsing, sessions and the status ladder. This layer owns stream identity,
 * the fixed request target, and the `RST_STREAM(CANCEL)` mapping (SEP `Exchange Behavior`, item 3).
 */
export function createPipeFetch(session: ClientHttp2Session): FetchLike {
    return async (url, init) => {
        if (session.closed || session.destroyed) {
            throw new SdkError(SdkErrorCode.NotConnected, 'The HTTP/2 session over stdio is closed.');
        }

        const target = new URL(String(url), MCP_STDIO_ORIGIN);
        if (target.host !== AUTHORITY) {
            throw new SdkError(
                SdkErrorCode.NotConnected,
                `HTTP/2 over stdio serves only ${MCP_STDIO_ORIGIN}; ${target.href} is not reachable over the pipes.`
            );
        }

        const method = (init?.method ?? 'GET').toUpperCase();
        const headers: http2.OutgoingHttpHeaders = {};
        for (const [name, value] of Object.entries(normalizeHeaders(init?.headers))) {
            const lower = name.toLowerCase();
            if (lower.startsWith(':') || FORBIDDEN_REQUEST_HEADERS[lower] === true) continue;
            headers[lower] = value;
        }

        const stream = session.request({
            ':method': method,
            ':scheme': 'http',
            ':authority': AUTHORITY,
            ':path': `${target.pathname}${target.search}`,
            ...headers
        });

        // Capture the body stream before any await: an HTTP/2 stream that ends while nobody is reading is
        // already 'close'd by the time a late `Readable.toWeb` attaches, which surfaces as a premature close.
        const bodyStream = Readable.toWeb(stream) as ReadableStream<Uint8Array>;

        const signal = init?.signal ?? undefined;
        const onAbort = () => {
            if (stream.destroyed) return;
            // SEP `Exchange Behavior`, item 3: closing the response stream is the cancellation signal.
            stream.close(http2.constants.NGHTTP2_CANCEL);
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        stream.once('close', () => signal?.removeEventListener('abort', onAbort));

        const body = init?.body;
        if (typeof body === 'string' || body instanceof Uint8Array) {
            stream.end(body);
        } else if (body === undefined || body === null) {
            stream.end();
        } else {
            stream.destroy();
            throw new SdkError(SdkErrorCode.SendFailed, 'HTTP/2 over stdio sends string and byte bodies only.');
        }

        const head = await waitForResponseHead(session, stream, signal);
        const responseHeaders = new Headers();
        for (const [name, value] of Object.entries(head.headers)) {
            if (name.startsWith(':') || value === undefined) continue;
            for (const entry of Array.isArray(value) ? value : [value]) responseHeaders.append(name, String(entry));
        }

        const hasBody = method !== 'HEAD' && head.status !== 204 && head.status !== 304;
        if (!hasBody) {
            stream.resume();
            return new Response(null, { status: head.status, statusText: STATUS_CODES[head.status] ?? '', headers: responseHeaders });
        }

        return new Response(bodyStream, {
            status: head.status,
            statusText: STATUS_CODES[head.status] ?? '',
            headers: responseHeaders
        });
    };
}

type ResponseHead = { readonly status: number; readonly headers: IncomingHttpHeaders };

function waitForResponseHead(
    session: http2.ClientHttp2Session,
    stream: http2.ClientHttp2Stream,
    signal: AbortSignal | undefined
): Promise<ResponseHead> {
    return new Promise<ResponseHead>((resolve, reject) => {
        const cleanup = () => {
            session.off('goaway', onGoaway);
            stream.off('response', onResponse);
            stream.off('close', onClose);
            stream.off('error', onError);
        };
        const onResponse = (headers: IncomingHttpHeaders) => {
            cleanup();
            resolve({ status: Number(headers[':status'] ?? 502), headers });
        };
        const onGoaway = (_errorCode: number, lastStreamID: number) => {
            const streamId = stream.id;
            if (streamId === undefined || streamId <= lastStreamID) return;
            // SEP `Process Lifecycle and Failure Handling` retry safety: a server `GOAWAY` naming a
            // `last_stream_id` below this stream proves it was not processed. Fail without replaying.
            cleanup();
            reject(
                new SdkError(
                    SdkErrorCode.ConnectionClosed,
                    `The server sent GOAWAY with last_stream_id ${lastStreamID} before processing stream ${streamId}.`
                )
            );
        };
        const onClose = () => {
            cleanup();
            // An aborted exchange rejects like `fetch` does, so the caller's intentional-abort path applies.
            reject(
                signal?.aborted
                    ? Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' })
                    : new SdkError(SdkErrorCode.ConnectionClosed, 'The HTTP/2 stream closed before response headers arrived.')
            );
        };
        const onError = (error: Error) => {
            cleanup();
            reject(error);
        };

        session.on('goaway', onGoaway);
        stream.once('response', onResponse);
        stream.once('close', onClose);
        stream.once('error', onError);
    });
}
