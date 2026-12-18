import type { ClientHttp2Session, Settings } from 'node:http2';
import http2 from 'node:http2';
import type { Duplex, Writable } from 'node:stream';

import type { ClientCapabilities, Implementation } from '@modelcontextprotocol/core-internal';
import { legacyProtocolVersions, modernProtocolVersions, SdkError, SdkErrorCode } from '@modelcontextprotocol/core-internal';

import { buildProbeRequest } from '../versionNegotiation';
import type { PipeInbox } from './inbox';
import { MCP_STDIO_ORIGIN } from './pipe';

/** The framing revision this transport introduces. Never part of the stock supported-versions lists. */
export const HTTP2_STDIO_REVISION = '2027-03-30';

/** Bootstrap discovery always travels as `2026-07-28`, whatever the client ultimately negotiates. */
export const BOOTSTRAP_DISCOVERY_REVISION = '2026-07-28';

/** Error codes that are recognized modern evidence: they must never trigger an `initialize` fallback. */
const NO_FALLBACK_ERROR_CODES: ReadonlySet<number> = new Set([
    -32_020, // HeaderMismatch
    -32_021, // MissingRequiredClientCapability
    -32_022 // UnsupportedProtocolVersion
]);

/**
 * What the client knows about its own pre-switch legacy traffic.
 *
 * The switch is only legal once every pending legacy response has been consumed and every open legacy
 * `subscriptions/listen` stream has closed; otherwise the client stays on legacy framing (SEP `Startup
 * Negotiation`, "Switching from Legacy STDIO to HTTP/2", item 2).
 */
export type LegacyQuiescePort = {
    /** Resolves once no legacy request is outstanding. */
    drain(): Promise<void>;
    /** Number of legacy `subscriptions/listen` streams still open. */
    openSubscriptions(): number;
    /** Cancel every open listen stream; resolves `true` when all closed within `deadlineMs`. */
    cancelSubscriptions(deadlineMs: number): Promise<boolean>;
};

/** The startup posture: nothing has been sent yet, so nothing can be outstanding. */
export const IDLE_LEGACY: LegacyQuiescePort = {
    async drain() {},
    openSubscriptions: () => 0,
    async cancelSubscriptions() {
        return true;
    }
};

export type DiscoveryOutcome =
    | { kind: 'result'; result: unknown }
    | { kind: 'rpc-error'; code: number; message: string; data?: unknown }
    | { kind: 'unusable'; error: unknown }
    | { kind: 'timeout' }
    | { kind: 'closed' };

export type FramingVerdict =
    | { kind: 'http2'; version: string }
    | { kind: 'legacy'; reason: 'no-modern-offered' | 'newest-mutual-is-legacy' | 'no-usable-answer' }
    | { kind: 'fail'; error: SdkError };

export type FramingNegotiationOptions = {
    inbox: PipeInbox;
    output: Writable;
    /** Revisions this transport offers, newest first. */
    supportedVersions: readonly string[];
    discoverTimeoutMs?: number;
    switchTimeoutMs?: number;
    quiesce?: LegacyQuiescePort;
    clientInfo?: Implementation;
    clientCapabilities?: ClientCapabilities;
};

/**
 * Decide the framing before any HTTP parser is attached.
 *
 * A client that offers no modern revision never sends a preface. A client that offers only the 2027 revision
 * sends it immediately (SEP "Client Startup", direct HTTP/2). A multi-version client probes with legacy
 * `server/discover` first, because preface bytes prevent a same-pipe fallback.
 */
export async function negotiateFraming(options: FramingNegotiationOptions): Promise<FramingVerdict> {
    const modern = modernProtocolVersions(options.supportedVersions);
    const legacy = legacyProtocolVersions(options.supportedVersions);
    if (modern.length === 0) return { kind: 'legacy', reason: 'no-modern-offered' };
    if (legacy.length === 0) return { kind: 'http2', version: modern[0]! };

    const outcome = await probeDiscovery(options);
    const verdict = classifyDiscovery(outcome, options.supportedVersions);
    if (verdict.kind !== 'http2') return verdict;

    if (!(await canSwitchNow(options.quiesce ?? IDLE_LEGACY, options.switchTimeoutMs ?? 2000))) {
        return { kind: 'legacy', reason: 'no-usable-answer' };
    }
    return verdict;
}

/**
 * Whether the switch may start now: drain pending legacy responses, then cancel open `subscriptions/listen`
 * streams and require them to close inside the deadline. A timeout keeps the connection on legacy framing.
 */
export async function canSwitchNow(port: LegacyQuiescePort, deadlineMs: number): Promise<boolean> {
    await port.drain();
    if (port.openSubscriptions() === 0) return true;
    return port.cancelSubscriptions(deadlineMs);
}

/** Map one discovery exchange onto a framing verdict (pure; the fallback matrix lives here). */
export function classifyDiscovery(outcome: DiscoveryOutcome, supportedVersions: readonly string[]): FramingVerdict {
    const legacy = legacyProtocolVersions(supportedVersions);
    const fallback = (reason: Extract<FramingVerdict, { kind: 'legacy' }>['reason'], advertised: readonly string[] = []): FramingVerdict =>
        legacy.length > 0 ? { kind: 'legacy', reason } : { kind: 'fail', error: unsupported(advertised) };
    /** Select the newest mutually supported revision: 2027 switches to HTTP/2, anything older stays legacy. */
    const pickNewest = (advertised: readonly string[]): FramingVerdict => {
        let newest: string | undefined;
        for (const version of supportedVersions) {
            if (advertised.includes(version) && (newest === undefined || version > newest)) newest = version;
        }
        if (newest === undefined) return { kind: 'fail', error: unsupported(advertised) };
        return newest === HTTP2_STDIO_REVISION
            ? { kind: 'http2', version: HTTP2_STDIO_REVISION }
            : { kind: 'legacy', reason: 'newest-mutual-is-legacy' };
    };

    switch (outcome.kind) {
        case 'result': {
            const advertised = advertisedVersions(outcome.result);
            if (advertised === undefined) return fallback('no-usable-answer');
            return pickNewest(advertised);
        }
        case 'rpc-error': {
            // `-32022` names the revisions the server supports; pick the newest mutual one (upgrading to HTTP/2
            // when `2027-03-30` is listed) and never fall back to `initialize` (SEP "Fallback to 2025-11-25").
            if (outcome.code === -32_022) {
                const advertised = supportedFromErrorData(outcome.data);
                if (advertised === undefined) return { kind: 'fail', error: unsupported([]) };
                return pickNewest(advertised);
            }
            // Recognized modern errors must not fall back to `initialize`.
            if (NO_FALLBACK_ERROR_CODES.has(outcome.code)) {
                return {
                    kind: 'fail',
                    error: new SdkError(
                        SdkErrorCode.EraNegotiationFailed,
                        `The server rejected discovery with ${outcome.code}: ${outcome.message}`,
                        { code: outcome.code, data: outcome.data }
                    )
                };
            }
            return fallback('no-usable-answer');
        }
        case 'timeout': {
            // On a local pipe, silence during discovery is a legacy server, not an outage.
            return fallback('no-usable-answer');
        }
        case 'closed':
        case 'unusable': {
            return fallback('no-usable-answer');
        }
    }
}

async function probeDiscovery(options: FramingNegotiationOptions): Promise<DiscoveryOutcome> {
    const timeoutMs = options.discoverTimeoutMs ?? 10_000;
    const id = 'http2-stdio-discover';
    const request = buildProbeRequest(
        id,
        BOOTSTRAP_DISCOVERY_REVISION,
        options.clientInfo ?? { name: 'http2-stdio', version: '0.0.0' },
        options.clientCapabilities ?? {}
    );

    await new Promise<void>((resolve, reject) => {
        options.output.write(`${JSON.stringify(request)}\n`, error => (error ? reject(error) : resolve()));
    });

    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) return { kind: 'timeout' };
        const event = await options.inbox.readEvent(remaining);
        if (event.kind === 'timeout') return { kind: 'timeout' };
        if (event.kind === 'closed') return { kind: 'closed' };

        let message: unknown;
        try {
            message = JSON.parse(event.line.toString('utf8').replace(/\r$/, ''));
        } catch {
            continue;
        }
        if (typeof message !== 'object' || message === null) continue;
        // Ignore server notifications and anything not answering this probe.
        if (!('id' in message) || message.id !== id) continue;
        if ('error' in message && typeof message.error === 'object' && message.error !== null) {
            const error = message.error as { code?: unknown; message?: unknown; data?: unknown };
            return {
                kind: 'rpc-error',
                code: typeof error.code === 'number' ? error.code : 0,
                message: typeof error.message === 'string' ? error.message : '',
                data: error.data
            };
        }
        return { kind: 'result', result: 'result' in message ? message.result : undefined };
    }
}

function advertisedVersions(result: unknown): string[] | undefined {
    if (typeof result !== 'object' || result === null) return undefined;
    if (!('supportedVersions' in result)) return undefined;
    const { supportedVersions } = result;
    if (!Array.isArray(supportedVersions)) return undefined;
    return supportedVersions.filter((version): version is string => typeof version === 'string');
}

/** The `error.data.supported` list an `UnsupportedProtocolVersionError` (`-32022`) carries. */
function supportedFromErrorData(data: unknown): string[] | undefined {
    if (typeof data !== 'object' || data === null || !('supported' in data)) return undefined;
    const { supported } = data as { supported: unknown };
    if (!Array.isArray(supported)) return undefined;
    return supported.filter((version): version is string => typeof version === 'string');
}

function unsupported(supported: readonly string[]): SdkError {
    return new SdkError(SdkErrorCode.EraNegotiationFailed, 'The server advertised no revision this client supports.', { supported });
}

/** Default deadline for the server's initial `SETTINGS` frame after the client preface. */
export const DEFAULT_SETTINGS_TIMEOUT_MS = 10_000;

export type Http2SessionStartOptions = {
    /** Deadline for the server's initial `SETTINGS` frame, in milliseconds. Defaults to 10s. */
    settingsTimeoutMs?: number;
};

/**
 * Open the cleartext HTTP/2 connection with prior knowledge over an already-connected pipe duplex and wait for
 * the server's initial `SETTINGS` frame.
 *
 * Creating the session is the moment the client preface is written (SEP `HTTP/2 Pipe Profile`, item 2); after
 * it, nothing but frames may travel on those pipes.
 */
export async function startHttp2Session(duplex: Duplex, options: Http2SessionStartOptions = {}): Promise<ClientHttp2Session> {
    const timeoutMs = options.settingsTimeoutMs ?? DEFAULT_SETTINGS_TIMEOUT_MS;
    const session = http2.connect(MCP_STDIO_ORIGIN, {
        createConnection: () => duplex,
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
            // Non-HTTP/2 bytes (for example a legacy JSON-RPC reply) make node:http2 fail the session with
            // ERR_HTTP2_ERROR before SETTINGS; report that as version incompatibility (SEP `Client Startup`).
            reject(
                error instanceof SdkError
                    ? error
                    : new SdkError(
                          SdkErrorCode.EraNegotiationFailed,
                          `The stdio server answered the HTTP/2 preface with non-HTTP/2 bytes (${error.message}); it is not compatible with HTTP/2 over stdio.`,
                          undefined,
                          { cause: error }
                      )
            );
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
