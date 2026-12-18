import type { IncomingHttpHeaders, ServerHttp2Stream } from 'node:http2';
import { Readable } from 'node:stream';

/** Header fields that describe an HTTP/1.1 connection and must not be reproduced on HTTP/2 (RFC 9113 §8.2.2). */
const FORBIDDEN_RESPONSE_HEADERS: Readonly<Record<string, true>> = {
    connection: true,
    'keep-alive': true,
    'proxy-connection': true,
    'transfer-encoding': true,
    upgrade: true,
    'content-length': true
};

const PIPE_AUTHORITY = 'mcp.stdio.invalid';

export type StreamHandler = (request: Request) => Promise<Response>;

/**
 * Serve one client-opened HTTP/2 stream as an HTTP request/response exchange.
 *
 * The stream becomes a `Request` with a half-duplex body; the handler's `Response` becomes `:status`, response
 * headers, and a body piped back on the same stream. A stream reset before the exchange completes aborts the
 * request signal, which is the cancellation path the stock handler already implements (SEP `Exchange Behavior`,
 * items 3 and 4).
 */
export function handleRequestStream(stream: ServerHttp2Stream, headers: IncomingHttpHeaders, handler: StreamHandler): void {
    if (rejectInvalidTarget(stream, headers)) return;

    const controller = new AbortController();
    let completed = false;

    stream.on('error', error => {
        if (!completed) controller.abort(error);
    });
    stream.once('close', () => {
        if (completed) return;
        // A reset (or a peer that went away) ends the exchange: the handler's result must not be written.
        completed = true;
        controller.abort(new Error('The client reset the HTTP/2 stream.'));
    });

    const request = buildRequest(stream, headers, controller.signal);

    handler(request).then(
        response => {
            if (completed || stream.destroyed || stream.closed) return;
            try {
                writeResponse(stream, response, () => {
                    completed = true;
                });
            } catch (error) {
                // The stream can be reset between the guard above and the write; that is a cancelled exchange, not a server fault.
                completed = true;
                if (!(error instanceof Error && 'code' in error && error.code === 'ERR_HTTP2_INVALID_STREAM')) throw error;
            }
        },
        (error: unknown) => {
            completed = true;
            if (stream.destroyed || stream.closed) return;
            try {
                if (!stream.headersSent) {
                    stream.respond({ ':status': 500, 'content-type': 'text/plain' });
                }
                stream.end(error instanceof Error ? error.message : String(error));
            } catch (writeError) {
                // The stream can be reset between the guard above and the write; that is a cancelled exchange, not a server fault.
                if (!(writeError instanceof Error && 'code' in writeError && writeError.code === 'ERR_HTTP2_INVALID_STREAM')) {
                    throw writeError;
                }
            }
        }
    );
}

/**
 * Reject requests outside the fixed pipe target with a body-less status (SEP `HTTP/2 Pipe Profile`): non-`POST`
 * → `405`, path other than `/` → `404`, scheme other than `http` or host other than `mcp.stdio.invalid` → `400`.
 */
function rejectInvalidTarget(stream: ServerHttp2Stream, headers: IncomingHttpHeaders): boolean {
    let status: number;
    if (headers[':method'] !== 'POST') status = 405;
    else if (headers[':path'] !== '/') status = 404;
    else if (headers[':scheme'] !== 'http' || headers[':authority'] !== PIPE_AUTHORITY) status = 400;
    else return false;

    stream.on('error', () => {});
    stream.on('close', () => {});
    // Drain any inbound DATA while answering; the rejection carries no body.
    stream.resume();
    stream.respond({ ':status': status });
    stream.end();
    return true;
}

function buildRequest(stream: ServerHttp2Stream, headers: IncomingHttpHeaders, signal: AbortSignal): Request {
    const method = String(headers[':method'] ?? 'GET').toUpperCase();
    const authority = String(headers[':authority'] ?? '');
    const path = String(headers[':path'] ?? '/');

    const requestHeaders = new Headers();
    for (const [name, value] of Object.entries(headers)) {
        if (name.startsWith(':') || value === undefined) continue;
        for (const entry of Array.isArray(value) ? value : [value]) requestHeaders.append(name, String(entry));
    }

    const init: RequestInit = { method, headers: requestHeaders, signal };
    if (method !== 'GET' && method !== 'HEAD') {
        init.body = Readable.toWeb(stream) as ReadableStream<Uint8Array>;
        init.duplex = 'half';
    }

    return new Request(`http://${authority}${path}`, init);
}

function writeResponse(stream: ServerHttp2Stream, response: Response, onComplete: () => void): void {
    if (stream.destroyed || stream.closed) return;
    const responseHeaders: Record<string, number | string> = { ':status': response.status };
    for (const [name, value] of response.headers.entries()) {
        const lower = name.toLowerCase();
        if (FORBIDDEN_RESPONSE_HEADERS[lower] === true) continue;
        responseHeaders[lower] = value;
    }

    stream.respond(responseHeaders);

    if (response.body === null) {
        stream.end();
        onComplete();
        return;
    }

    stream.once('finish', onComplete);
    Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]).pipe(stream);
}
