import type { ClientHttp2Session, Settings } from 'node:http2';
import http2 from 'node:http2';
import type { Duplex } from 'node:stream';

import { SdkError, SdkErrorCode } from '@modelcontextprotocol/core-internal';

import { MCP_STDIO_ORIGIN } from './pipe';

/** Default deadline for the server's initial `SETTINGS` frame. */
export const DEFAULT_SETTINGS_TIMEOUT_MS = 10_000;

export type Http2SessionStartOptions = {
    /** Deadline for the server's initial `SETTINGS` frame, in milliseconds. Defaults to 10s. */
    settingsTimeoutMs?: number;
};

/**
 * Open the cleartext HTTP/2 connection with prior knowledge (SEP `HTTP/2 Pipe Profile`, item 2) over an
 * already-connected pipe duplex, and wait for the server's initial `SETTINGS` frame.
 *
 * The client sends the 24-byte preface itself; `node:http2` does it when the session starts. A server that
 * answers with anything other than a `SETTINGS` frame fails startup within the deadline.
 */
export async function startHttp2Session(duplex: Duplex, options: Http2SessionStartOptions = {}): Promise<ClientHttp2Session> {
    const timeoutMs = options.settingsTimeoutMs ?? DEFAULT_SETTINGS_TIMEOUT_MS;
    const session = http2.connect(MCP_STDIO_ORIGIN, {
        createConnection: () => duplex,
        // SEP `HTTP/2 Pipe Profile`, item 4: the client never accepts pushes.
        settings: { enablePush: false }
    });

    try {
        await waitForRemoteSettings(session, timeoutMs);
    } catch (error) {
        session.destroy();
        throw error;
    }

    return session;
}

function waitForRemoteSettings(session: ClientHttp2Session, timeoutMs: number): Promise<Settings> {
    return new Promise<Settings>((resolve, reject) => {
        const cleanup = () => {
            clearTimeout(timer);
            session.off('remoteSettings', onSettings);
            session.off('error', onError);
            session.off('close', onClose);
        };
        const onSettings = (settings: Settings) => {
            cleanup();
            resolve(settings);
        };
        const onError = (error: Error) => {
            cleanup();
            reject(error);
        };
        const onClose = () => {
            cleanup();
            reject(new SdkError(SdkErrorCode.ConnectionClosed, 'The HTTP/2 session closed before the server sent its SETTINGS frame.'));
        };
        const timer = setTimeout(() => {
            cleanup();
            reject(
                new SdkError(
                    SdkErrorCode.RequestTimeout,
                    `The stdio server did not send an HTTP/2 SETTINGS frame within ${timeoutMs} ms; it may not speak HTTP/2 over stdio.`,
                    { timeoutMs }
                )
            );
        }, timeoutMs);

        session.once('remoteSettings', onSettings);
        session.once('error', onError);
        session.once('close', onClose);
    });
}
