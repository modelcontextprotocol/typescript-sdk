import type { ChildProcess } from 'node:child_process';
import type { ClientHttp2Session } from 'node:http2';
import process from 'node:process';
import { PassThrough } from 'node:stream';

import type {
    ClientCapabilities,
    Implementation,
    JSONRPCMessage,
    Transport,
    TransportSendOptions
} from '@modelcontextprotocol/core-internal';
import { SdkError, SdkErrorCode } from '@modelcontextprotocol/core-internal';
import spawn from 'cross-spawn';

import type { StdioServerParameters } from '../stdio';
import { getDefaultEnvironment } from '../stdio';
import { StreamableHTTPClientTransport } from '../streamableHttp';
import { createPipeFetch } from './fetch';
import { PipeInbox } from './inbox';
import { LegacyPipeTransport } from './legacyPipe';
import type { LegacyQuiescePort } from './negotiate';
import { HTTP2_STDIO_REVISION, negotiateFraming, startHttp2Session } from './negotiate';
import { createPipeDuplex, MCP_STDIO_ORIGIN } from './pipe';

/** Revisions a multi-version client offers, newest first, unless the caller narrows the list. */
const DEFAULT_SUPPORTED_VERSIONS = [HTTP2_STDIO_REVISION, '2026-07-28', '2025-11-25'] as const;

export type Http2StdioServerParameters = StdioServerParameters & {
    /** Deadline for the server's initial HTTP/2 `SETTINGS` frame, in milliseconds. Defaults to 10s. */
    settingsTimeoutMs?: number;
    /** Deadline for the legacy bootstrap-discovery reply, in milliseconds. Defaults to 10s. */
    discoverTimeoutMs?: number;
    /** Deadline for closing open legacy subscriptions before the switch. Defaults to 2s. */
    switchTimeoutMs?: number;
    /**
     * Revisions this transport offers, newest first.
     *
     * Defaults to `['2027-03-30', '2026-07-28', '2025-11-25']`: a multi-version client that probes with legacy
     * `server/discover` first. A list with no pre-`2027-03-30` entry sends the preface immediately; a list with
     * no modern entry never negotiates framing and stays on legacy STDIO.
     */
    supportedVersions?: readonly string[];
    /** Identity and capabilities carried by the bootstrap-discovery request. */
    clientInfo?: Implementation;
    clientCapabilities?: ClientCapabilities;
    /** How the pre-switch legacy traffic is drained before the switch. Defaults to "nothing outstanding". */
    quiesce?: LegacyQuiescePort;
};

/**
 * Client transport that spawns a process and negotiates cleartext HTTP/2 over its inherited `stdin`/`stdout`.
 *
 * Framing is decided on the raw bytes before any parser attaches (SEP `Startup Negotiation`). Once the peer
 * accepts the switch, every HTTP semantic is delegated to the stock `StreamableHTTPClientTransport` through an
 * injected `FetchLike`; when the peer stays on legacy framing, the same running process is served by the stock
 * newline-JSON transport (Project PRD, D1).
 */
export class Http2StdioClientTransport implements Transport {
    private _process?: ChildProcess;
    private _session?: ClientHttp2Session;
    private _inner?: Transport;
    private _legacy?: LegacyPipeTransport;
    private readonly _params: Http2StdioServerParameters;
    private readonly _stderrStream: PassThrough | null = null;
    private _closing = false;
    private _closed = false;

    onclose?: () => void;
    onerror?: (error: Error) => void;
    onmessage?: (message: JSONRPCMessage) => void;

    /** Streamable HTTP opens one response stream per request, so an aborted stream is the cancellation signal. */
    readonly hasPerRequestStream = true;

    constructor(server: Http2StdioServerParameters) {
        this._params = server;
        if (server.stderr === 'pipe' || server.stderr === 'overlapped') {
            this._stderrStream = new PassThrough();
        }
    }

    /**
     * The child's `stderr` stream when `stderr: 'pipe'`.
     *
     * Exposed as `getStderr()` plus a stdio-shaped `stderr` getter: `detectProbeTransportKind` recognizes a stdio
     * transport structurally so a connect-time discovery timeout falls back to legacy `initialize` (SEP
     * `Fallback to 2025-11-25`); `readStdioServerParams` still rejects the sibling-probe path because this class
     * does not inherit `StdioClientTransport`'s `_dispose`, so the probe runs in place.
     */
    getStderr(): PassThrough | null {
        return this._stderrStream;
    }

    get stderr(): PassThrough | null {
        return this._stderrStream;
    }

    /** The spawned child's pid, or `undefined` before startup. */
    getPid(): number | undefined {
        return this._process?.pid;
    }

    get pid(): number | undefined {
        return this._process?.pid;
    }

    /** `'legacy'` until the peer completes the preface, then `'http2'`. */
    get framing(): 'legacy' | 'http2' {
        return this._inner === undefined || this._legacy !== undefined ? 'legacy' : 'http2';
    }

    get sessionId(): string | undefined {
        return this._inner?.sessionId;
    }

    async start(): Promise<void> {
        if (this._process) {
            throw new SdkError(
                SdkErrorCode.AlreadyConnected,
                'Http2StdioClientTransport already started; Client.connect() calls start() automatically.'
            );
        }

        const params = this._params;
        const child = spawn(params.command, params.args ?? [], {
            env: { ...getDefaultEnvironment(), ...params.env },
            stdio: ['pipe', 'pipe', this._stderrStream ? 'pipe' : (params.stderr ?? 'inherit')],
            shell: false,
            windowsHide: process.platform === 'win32',
            cwd: params.cwd
        });
        this._process = child;

        try {
            await new Promise<void>((resolve, reject) => {
                child.once('spawn', resolve);
                child.once('error', reject);
            });

            const { stdin, stdout } = child;
            if (!stdin || !stdout) {
                throw new SdkError(SdkErrorCode.NotConnected, 'The spawned process has no stdin/stdout pipes.');
            }
            if (this._stderrStream && child.stderr) {
                // Keep reading even when the caller has not attached a consumer yet: a full stderr pipe must not
                // block the child's shutdown writes (SEP `Process Lifecycle and Failure Handling`). Data stays
                // buffered in the PassThrough for a later reader.
                child.stderr.on('data', chunk => {
                    this._stderrStream?.write(chunk);
                });
            }

            child.on('error', error => this.onerror?.(error));
            child.once('close', () => {
                this._process = undefined;
                this._emitClose();
            });
            stdin.on('error', error => this.onerror?.(error));

            const inbox = new PipeInbox(stdout);
            const verdict = await negotiateFraming({
                inbox,
                output: stdin,
                supportedVersions: params.supportedVersions ?? DEFAULT_SUPPORTED_VERSIONS,
                discoverTimeoutMs: params.discoverTimeoutMs,
                switchTimeoutMs: params.switchTimeoutMs,
                quiesce: params.quiesce,
                clientInfo: params.clientInfo,
                clientCapabilities: params.clientCapabilities
            });
            if (verdict.kind === 'fail') throw verdict.error;

            if (verdict.kind === 'http2') {
                const duplex = createPipeDuplex({ input: stdout, output: stdin });
                const remainder = inbox.detach();
                if (remainder.length > 0) duplex.unshift(remainder);
                const session = await startHttp2Session(duplex, { settingsTimeoutMs: params.settingsTimeoutMs });
                this._session = session;
                session.on('error', error => this.onerror?.(error));
                session.once('close', () => {
                    if (!this._closing) this._emitClose();
                });
                const inner = new StreamableHTTPClientTransport(new URL(MCP_STDIO_ORIGIN), { fetch: createPipeFetch(session) });
                this._inner = inner;
                inner.onmessage = message => this.onmessage?.(message);
                inner.onerror = error => this.onerror?.(error);
                inner.onclose = () => this._emitClose();
                await inner.start();
                return;
            }

            const legacy = new LegacyPipeTransport(inbox, stdin);
            this._legacy = legacy;
            this._inner = legacy;
            legacy.onmessage = message => this.onmessage?.(message);
            legacy.onerror = error => this.onerror?.(error);
            legacy.onclose = () => this._emitClose();
            await legacy.start();
        } catch (error) {
            // SEP `Client Startup` / `Fallback to 2025-11-25`: an incompatible or timed-out startup shuts the
            // subprocess down before the failure is reported.
            await this._abortStart(child);
            throw error;
        }
    }

    async send(message: JSONRPCMessage, options?: TransportSendOptions): Promise<void> {
        if (!this._inner) {
            throw new SdkError(SdkErrorCode.NotConnected, 'Http2StdioClientTransport is not connected.');
        }
        return this._inner.send(message, options);
    }

    setProtocolVersion(version: string): void {
        this._inner?.setProtocolVersion?.(version);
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

        const child = this._process;
        if (!child) {
            this._emitClose();
            return;
        }
        await terminateChild(child);
        this._emitClose();
    }

    private async _abortStart(child: ChildProcess): Promise<void> {
        try {
            await this._inner?.close();
        } catch {
            // Teardown of a failed start must not mask the cause.
        }
        this._inner = undefined;
        this._legacy = undefined;
        this._session?.destroy();
        this._session = undefined;
        await terminateChild(child);
    }

    private _emitClose(): void {
        if (this._closed) return;
        this._closed = true;
        this.onclose?.();
    }
}

/** Close the child's `stdin`, then escalate to `SIGTERM`/`SIGKILL` when it does not exit in time. */
async function terminateChild(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
    if (child.stdin && !child.stdin.destroyed) child.stdin.end();
    // Keep both output pipes readable until the child exits so full OS pipe buffers cannot block shutdown.
    child.stdout?.resume();
    child.stderr?.resume();
    if (!(await waitForExit(child, 2000))) {
        child.kill('SIGTERM');
        if (!(await waitForExit(child, 2000))) child.kill('SIGKILL');
    }
}

/** Resolve `true` when the child exits before the deadline. Written with the executor form because Node 20 has no `Promise.withResolvers`. */
function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
    return new Promise<boolean>(resolve => {
        const timer = setTimeout(() => resolve(false), timeoutMs);
        child.once('exit', () => {
            clearTimeout(timer);
            resolve(true);
        });
    });
}
