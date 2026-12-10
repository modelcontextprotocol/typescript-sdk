import type { Writable } from 'node:stream';

import type { JSONRPCMessage, MessageExtraInfo, ServerCapabilities, Transport } from '@modelcontextprotocol/core-internal';
import { deserializeMessage, ProtocolErrorCode, SdkError, SdkErrorCode, serializeMessage } from '@modelcontextprotocol/core-internal';

import type { McpServerFactory } from '../createMcpHandler';
import type { McpServer } from '../mcp';
import type { Server } from '../server';
import type { FramingDemux } from './sniff';

export type LegacyPhaseOptions = {
    demux: FramingDemux;
    output: Writable;
    /** Revisions this endpoint serves. A listed pre-`2027-03-30` revision makes the legacy leg serve traffic. */
    supportedVersions: readonly string[];
    factory: McpServerFactory;
    /** Deadline from the first preface byte to a validated, complete preface. */
    prefaceTimeoutMs?: number;
    /** Bound on waiting for in-flight legacy replies before the parser swap. */
    flushTimeoutMs?: number;
    onerror?: (error: Error) => void;
};

export type LegacyPhaseOutcome = { kind: 'switched'; prefix: Buffer } | { kind: 'closed' } | { kind: 'failed'; error: Error };

const FIRST_HTTP2_REVISION = '2027-03-30';
const HIGHEST_LEGACY_REVISION = '2025-11-25';

/**
 * The newline-JSON phase of a connection that may later switch to HTTP/2.
 *
 * Answers `server/discover` from the configured revisions, serves or rejects every other legacy message, and
 * returns as soon as the 24-byte preface is complete, with every unconsumed byte handed back for the HTTP/2
 * session (SEP `Startup Negotiation`, "Server Startup" and "Switching from Legacy STDIO to HTTP/2").
 */
export class LegacyPhase {
    private readonly _supportedVersions: readonly string[];
    private readonly _servesLegacy: boolean;
    private readonly _prefaceTimeoutMs: number;
    private readonly _flushTimeoutMs: number;
    private readonly _pending = new Set<string | number>();
    private _drainWaiters: Array<() => void> = [];
    private _writeChain: Promise<void> = Promise.resolve();
    private _product: McpServer | Server | undefined;
    private _channel: ChannelTransport | undefined;

    constructor(private readonly _options: LegacyPhaseOptions) {
        this._supportedVersions = _options.supportedVersions;
        this._servesLegacy = this._supportedVersions.some(version => version < FIRST_HTTP2_REVISION);
        this._prefaceTimeoutMs = _options.prefaceTimeoutMs ?? 10_000;
        this._flushTimeoutMs = _options.flushTimeoutMs ?? 2000;
    }

    /** Run until the peer switches framing, closes the pipe, or framing fails. */
    async run(): Promise<LegacyPhaseOutcome> {
        let prefaceStartedAt: number | undefined;
        for (;;) {
            const line = this._options.demux.takeLine();
            if (line !== undefined) {
                await this._handleLine(line);
                continue;
            }
            if (this._options.demux.prefaceReady) {
                await this.flush();
                return { kind: 'switched', prefix: this._options.demux.detach() };
            }
            if (this._options.demux.looksLikePreface) {
                prefaceStartedAt ??= Date.now();
                const remaining = this._prefaceTimeoutMs - (Date.now() - prefaceStartedAt);
                if (remaining <= 0 || !(await this._options.demux.awaitPreface(remaining))) {
                    return { kind: 'failed', error: this._prefaceError() };
                }
                continue;
            }
            if (this._options.demux.failure) {
                return { kind: 'failed', error: this._options.demux.failure };
            }
            if (this._options.demux.ended) {
                await this.flush();
                return { kind: 'closed' };
            }
            // Idle legacy connection: wake periodically to re-check, never treat silence as failure.
            await this._options.demux.wait(this._prefaceTimeoutMs);
        }
    }

    /** Wait until every dispatched legacy request has been answered, and every written line has flushed. */
    async flush(): Promise<void> {
        const deadline = Date.now() + this._flushTimeoutMs;
        while (this._pending.size > 0) {
            const remaining = deadline - Date.now();
            if (remaining <= 0) {
                this._report(new Error(`${this._pending.size} legacy request(s) unanswered before the parser swap.`));
                break;
            }
            await new Promise<void>(resolve => {
                const timer = setTimeout(resolve, remaining);
                this._drainWaiters.push(() => {
                    clearTimeout(timer);
                    resolve();
                });
            });
        }
        await this._writeChain;
    }

    /** Close the per-connection instance, if the legacy leg created one. */
    async close(): Promise<void> {
        await this.flush();
        await this._product?.close().catch(() => {});
        this._product = undefined;
        this._channel = undefined;
    }

    private async _handleLine(line: Buffer): Promise<void> {
        let message: JSONRPCMessage;
        try {
            message = deserializeMessage(line.toString('utf8').replace(/\r$/, ''));
        } catch (error) {
            // Same posture as the stdio transport: non-JSON lines are ignored, schema failures are reported.
            if (error instanceof SyntaxError) return;
            this._report(error);
            return;
        }

        if ('method' in message && message.method === 'server/discover') {
            await this._answerDiscover(message);
            return;
        }
        if (!('method' in message)) return;

        if (this._servesLegacy) {
            await this._dispatch(message);
            return;
        }
        await this._rejectUnsupported(message);
    }

    private async _answerDiscover(message: JSONRPCMessage & { method: string }): Promise<void> {
        const id = requestIdOf(message);
        if (id === undefined || id === null) return;
        await this._write({
            jsonrpc: '2.0',
            id,
            result: {
                supportedVersions: [...this._supportedVersions],
                capabilities: await this._capabilitiesForDiscover()
            }
        });
    }

    private async _capabilitiesForDiscover(): Promise<ServerCapabilities> {
        // A 2027-only endpoint still answers discovery (SEP "Server Startup"); it has no legacy serving, so the
        // answer carries an empty capability set and the client learns the real one on the framed handshake.
        if (!this._servesLegacy) return {};
        return asServer(await this._ensureProduct()).getCapabilities();
    }

    private async _rejectUnsupported(message: JSONRPCMessage & { method: string }): Promise<void> {
        if (!('id' in message) || message.id === undefined) return;
        await this._write({
            jsonrpc: '2.0',
            id: message.id,
            error: {
                code: ProtocolErrorCode.UnsupportedProtocolVersion,
                message: `Unsupported protocol version: ${HIGHEST_LEGACY_REVISION} (supported: ${this._supportedVersions.join(', ')})`,
                data: { supported: [...this._supportedVersions], requested: HIGHEST_LEGACY_REVISION }
            }
        });
    }

    private async _dispatch(message: JSONRPCMessage & { method: string }): Promise<void> {
        await this._ensureProduct();
        const channel = this._ensureChannel();
        const id = requestIdOf(message);
        if (id !== undefined && id !== null) this._pending.add(id);
        channel.inject(message);
    }

    private async _ensureProduct(): Promise<McpServer | Server> {
        if (this._product) return this._product;
        const product = await this._options.factory({ era: 'legacy' });
        await product.connect(this._ensureChannel());
        this._product = product;
        return product;
    }

    private _ensureChannel(): ChannelTransport {
        this._channel ??= new ChannelTransport(
            message => this._trackOutbound(message),
            message => this._write(message)
        );
        return this._channel;
    }

    private _trackOutbound(message: JSONRPCMessage): void {
        if ('method' in message) return;
        if (!('id' in message) || message.id === undefined) return;
        this._pending.delete(message.id);
        if (this._pending.size === 0) {
            for (const waiter of this._drainWaiters.splice(0)) waiter();
        }
    }

    private _write(message: JSONRPCMessage): Promise<void> {
        this._trackOutbound(message);
        const line = serializeMessage(message);
        this._writeChain = this._writeChain.then(
            () =>
                new Promise<void>((resolve, reject) => {
                    this._options.output.write(line, error => (error ? reject(error) : resolve()));
                })
        );
        return this._writeChain;
    }

    private _prefaceError(): Error {
        return new SdkError(
            SdkErrorCode.RequestTimeout,
            `The HTTP/2 client preface was not completed within ${this._prefaceTimeoutMs} ms; the peer is not speaking HTTP/2.`,
            { timeoutMs: this._prefaceTimeoutMs }
        );
    }

    private _report(error: unknown): void {
        this._options.onerror?.(error instanceof Error ? error : new Error(String(error)));
    }
}

/** The transport a per-connection legacy instance is attached to: it writes straight to the pipe. */
class ChannelTransport implements Transport {
    onclose?: () => void;
    onerror?: (error: Error) => void;
    onmessage?: (<T extends JSONRPCMessage>(message: T, extra?: MessageExtraInfo) => void) | undefined;

    constructor(
        private readonly _onOutbound: (message: JSONRPCMessage) => void,
        private readonly _write: (message: JSONRPCMessage) => Promise<void>
    ) {}

    async start(): Promise<void> {
        // The legacy phase owns the pipe; the channel only routes messages.
    }

    async send(message: JSONRPCMessage): Promise<void> {
        this._onOutbound(message);
        await this._write(message);
    }

    async close(): Promise<void> {
        this.onclose?.();
    }

    inject(message: JSONRPCMessage): void {
        this.onmessage?.(message);
    }
}

/** The request id of a message, or `undefined` for notifications. */
function requestIdOf(message: JSONRPCMessage): string | number | undefined {
    return 'id' in message ? message.id : undefined;
}

function asServer(product: McpServer | Server): Server {
    return 'server' in product ? product.server : product;
}
