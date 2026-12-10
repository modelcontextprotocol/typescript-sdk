import type { ChildProcess } from 'node:child_process';
import type { ClientHttp2Session } from 'node:http2';
import process from 'node:process';
import { PassThrough } from 'node:stream';

import type { JSONRPCMessage, Transport, TransportSendOptions } from '@modelcontextprotocol/core-internal';
import { SdkError, SdkErrorCode } from '@modelcontextprotocol/core-internal';
import spawn from 'cross-spawn';

import type { StdioServerParameters } from '../stdio';
import { getDefaultEnvironment } from '../stdio';
import { StreamableHTTPClientTransport } from '../streamableHttp';
import { createPipeFetch } from './fetch';
import { startHttp2Session } from './negotiate';
import { createPipeDuplex, MCP_STDIO_ORIGIN } from './pipe';

export type Http2StdioServerParameters = StdioServerParameters & {
    /** Deadline for the server's initial HTTP/2 `SETTINGS` frame, in milliseconds. Defaults to 10s. */
    settingsTimeoutMs?: number;
};

/**
 * Client transport that spawns a process and speaks cleartext HTTP/2 over its inherited `stdin`/`stdout`.
 *
 * This is a facade: it owns the subprocess, the pipe duplex, and startup, then hands every HTTP semantic to the
 * stock `StreamableHTTPClientTransport` through an injected `FetchLike`. See the Project PRD, D1.
 */
export class Http2StdioClientTransport implements Transport {
    private _process?: ChildProcess;
    private _session?: ClientHttp2Session;
    private _inner?: StreamableHTTPClientTransport;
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
     * Deliberately not named `stderr`: `versionNegotiation.detectProbeTransportKind` structurally recognizes a
     * stdio transport by the presence of `stderr` and `pid`, and this transport must probe in place instead of
     * via a short-lived sibling process (Project PRD, D2).
     */
    getStderr(): PassThrough | null {
        return this._stderrStream;
    }

    /** The spawned child's pid, or `undefined` before startup. */
    getPid(): number | undefined {
        return this._process?.pid;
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

        await new Promise<void>((resolve, reject) => {
            child.once('spawn', resolve);
            child.once('error', reject);
        });

        const { stdin, stdout } = child;
        if (!stdin || !stdout) {
            throw new SdkError(SdkErrorCode.NotConnected, 'The spawned process has no stdin/stdout pipes.');
        }
        if (this._stderrStream) {
            child.stderr?.pipe(this._stderrStream);
        }

        child.on('error', error => this.onerror?.(error));
        child.once('close', () => {
            this._process = undefined;
            this._emitClose();
        });
        stdin.on('error', error => this.onerror?.(error));

        const duplex = createPipeDuplex({ input: stdout, output: stdin });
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
    }

    async send(message: JSONRPCMessage, options?: TransportSendOptions): Promise<void> {
        if (!this._inner) {
            throw new SdkError(SdkErrorCode.NotConnected, 'Http2StdioClientTransport is not connected.');
        }
        return this._inner.send(message, options);
    }

    setProtocolVersion(version: string): void {
        this._inner?.setProtocolVersion(version);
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
        if (child.stdin && !child.stdin.destroyed) {
            child.stdin.end();
        }
        if (!(await waitForExit(child, 2000))) {
            child.kill('SIGTERM');
            if (!(await waitForExit(child, 2000))) child.kill('SIGKILL');
        }
        this._emitClose();
    }

    private _emitClose(): void {
        if (this._closed) return;
        this._closed = true;
        this.onclose?.();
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
