import type { Http2Server, ServerHttp2Session, Settings } from 'node:http2';
import type { Duplex } from 'node:stream';

import { SdkError, SdkErrorCode } from '@modelcontextprotocol/core-internal';

/** Default deadline for the client's HTTP/2 preface and initial `SETTINGS` frame. */
export const DEFAULT_PREFACE_TIMEOUT_MS = 10_000;

export type Http2AcceptOptions = {
    /** Deadline for the client's preface and initial `SETTINGS` frame, in milliseconds. Defaults to 10s. */
    prefaceTimeoutMs?: number;
};

/**
 * Server `SETTINGS` for the pipe profile: no push, and enough concurrent streams for ordinary requests to run
 * alongside long-lived subscription streams (SEP `HTTP/2 Pipe Profile`, items 4 and 5).
 */
export const PIPE_SERVER_SETTINGS: Settings = {
    enablePush: false,
    maxConcurrentStreams: 100
};

/**
 * Attach an HTTP/2 server session to an already-connected pipe duplex.
 *
 * `node:http2` validates the 24-byte client preface itself (SEP `HTTP/2 Pipe Profile`, item 2); anything else on
 * the pipe fails the session, which ends startup here. The server writes nothing before that point, so its
 * `SETTINGS` frame is the first byte it emits.
 */
export async function acceptHttp2Session(
    server: Http2Server,
    duplex: Duplex,
    options: Http2AcceptOptions = {}
): Promise<ServerHttp2Session> {
    const timeoutMs = options.prefaceTimeoutMs ?? DEFAULT_PREFACE_TIMEOUT_MS;
    // Listen before attaching: `node:http2` may create the session synchronously inside `emit('connection')`.
    const waiting = waitForSession(server, timeoutMs);
    server.emit('connection', duplex);
    return waiting;
}

function waitForSession(server: Http2Server, timeoutMs: number): Promise<ServerHttp2Session> {
    return new Promise<ServerHttp2Session>((resolve, reject) => {
        const cleanup = () => {
            clearTimeout(timer);
            server.off('session', onSession);
            server.off('sessionError', onSessionError);
        };
        const onSession = (session: ServerHttp2Session) => {
            cleanup();
            resolve(session);
        };
        const onSessionError = (error: Error) => {
            cleanup();
            reject(
                new SdkError(
                    SdkErrorCode.ConnectionClosed,
                    `The stdio peer did not open an HTTP/2 session (${error.message}); it must send the HTTP/2 client preface first.`,
                    undefined,
                    { cause: error }
                )
            );
        };
        const timer = setTimeout(() => {
            cleanup();
            reject(
                new SdkError(
                    SdkErrorCode.RequestTimeout,
                    `No HTTP/2 client preface arrived within ${timeoutMs} ms; the peer may not speak HTTP/2 over stdio.`,
                    { timeoutMs }
                )
            );
        }, timeoutMs);

        server.once('session', onSession);
        server.once('sessionError', onSessionError);
    });
}
