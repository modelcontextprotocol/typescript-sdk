import type { ChildProcess, IOType } from 'node:child_process';
import process from 'node:process';
import type { Stream } from 'node:stream';
import { PassThrough } from 'node:stream';

import type { JSONRPCMessage, Transport } from '@modelcontextprotocol/core-internal';
import { ReadBuffer, SdkError, SdkErrorCode, serializeMessage } from '@modelcontextprotocol/core-internal';
import spawn from 'cross-spawn';

export type StdioServerParameters = {
    /**
     * The executable to run to start the server.
     */
    command: string;

    /**
     * Command line arguments to pass to the executable.
     */
    args?: string[];

    /**
     * The environment to use when spawning the process.
     *
     * If not specified, the result of {@linkcode getDefaultEnvironment} will be used.
     */
    env?: Record<string, string>;

    /**
     * How to handle stderr of the child process. This matches the semantics of Node's `child_process.spawn`.
     *
     * The default is `"inherit"`, meaning messages to stderr will be printed to the parent process's stderr.
     */
    stderr?: IOType | Stream | number;

    /**
     * The working directory to use when spawning the process.
     *
     * If not specified, the current working directory will be inherited.
     */
    cwd?: string;

    /**
     * Maximum size of the read buffer in bytes. If a single message exceeds
     * this size the transport will emit an error and close.
     *
     * Defaults to 10 MB.
     */
    maxBufferSize?: number;

    /**
     * Kill the entire process tree when {@linkcode StdioClientTransport.close} is called.
     *
     * MCP servers are commonly launched through a wrapper (`npx`, `uvx`, `python -m`).
     * `ChildProcess.kill()` signals only the direct child, so the wrapper's children survive
     * as orphans. When this is `true`, the child is spawned as its own process-group leader
     * (POSIX) and `close()` signals the whole group; on Windows the tree is torn down with
     * `taskkill /T /F`.
     *
     * Note: this only runs when `close()` is actually invoked — a host killed with
     * SIGKILL cannot trigger it, so this is a teardown convenience, not a lifetime
     * guarantee.
     *
     * Caveat: on POSIX, `detached: true` also calls `setsid()`, moving the child out of
     * the terminal's foreground process group. If the host is killed by a terminal signal
     * (e.g. Ctrl+C) without `close()` running, the child is no longer signalled and can be
     * orphaned — the same class of trade-off as the SIGKILL note above: this option only
     * helps when `close()` actually runs.
     *
     * Defaults to `false`, preserving the current signal-propagation behaviour.
     */
    killProcessTree?: boolean;
};

/**
 * Environment variables to inherit by default, if an environment is not explicitly given.
 */
export const DEFAULT_INHERITED_ENV_VARS =
    process.platform === 'win32'
        ? [
              'APPDATA',
              'COMSPEC',
              'HOMEDRIVE',
              'HOMEPATH',
              'LOCALAPPDATA',
              'PATH',
              'PATHEXT',
              'PROCESSOR_ARCHITECTURE',
              'PROGRAMDATA',
              'PROGRAMFILES',
              'PROGRAMFILES(X86)',
              'PROGRAMW6432',
              'SYSTEMDRIVE',
              'SYSTEMROOT',
              'TEMP',
              'USERNAME',
              'USERPROFILE',
              'WINDIR'
          ]
        : /* list inspired by the default env inheritance of sudo */
          ['HOME', 'LOGNAME', 'PATH', 'SHELL', 'TERM', 'USER'];

/**
 * Returns a default environment object including only environment variables deemed safe to inherit.
 */
export function getDefaultEnvironment(): Record<string, string> {
    const env: Record<string, string> = {};

    for (const key of DEFAULT_INHERITED_ENV_VARS) {
        const value = process.env[key];
        if (value === undefined) {
            continue;
        }

        if (value.startsWith('()')) {
            // Skip functions, which are a security risk.
            continue;
        }

        env[key] = value;
    }

    return env;
}

function withDefaultEnvironment(env: Record<string, string>): Record<string, string> {
    const defaults = getDefaultEnvironment();

    if (process.platform === 'win32') {
        // Given both `PATH` and `Path`, Node passes only `PATH` to the child, so that key must hold the caller's value.
        for (const [name, value] of Object.entries(env)) {
            if (name.toUpperCase() in defaults) {
                defaults[name.toUpperCase()] = value;
            }
        }
    }

    return { ...defaults, ...env };
}

/**
 * Client transport for stdio: this will connect to a server by spawning a process and communicating with it over stdin/stdout.
 *
 * This transport is only available in Node.js environments.
 */
export class StdioClientTransport implements Transport {
    private _process?: ChildProcess;
    private _readBuffer: ReadBuffer;
    private _serverParams: StdioServerParameters;
    private _stderrStream: PassThrough | null = null;

    onclose?: () => void;
    onerror?: (error: Error) => void;
    onmessage?: (message: JSONRPCMessage) => void;

    constructor(server: StiioServerParameters) {
        this._serverParams = server;
        this._readBuffer = new ReadBuffer({ maxBufferSize: server.maxBufferSize });
        if (server.stderr === 'pipe' || server.stderr === 'overlapped') {
            this._stderrStream = new PassThrough();
        }
    }

    /**
     * Starts the server process and prepares to communicate with it.
     */
    async start(): Promise<void> {
        if (this._process) {
            throw new Error(
                'StdioClientTransport already started! If using Client class, note that connect() calls start() automatically.'
            );
        }

        return new Promise((resolve, reject) => {
            this._process = spawn(this._serverParams.command, this._serverParams.args ?? [], {
                // merge default env with server env because mcp server needs some env vars
                env: withDefaultEnvironment(this._serverParams.env ?? {}),
                stdio: ['pipe', 'pipe', this._serverParams.stderr ?? 'inherit'],
                shell: false,
                // Own process group, so close() can signal the whole tree. Windows has no
                // process groups in this sense; `taskkill /T` covers it there.
                detached: this._serverParams.killProcessTree === true && process.platform !== 'win32',
                windowsHide: process.platform === 'win32',
                cwd: this._serverParams.cwd
            });

            this._process.on('error', error => {
                reject(error);
                this.onerror?.(error);
            });

            this._process.on('spawn', () => {
                resolve();
            });

            this._process.on('close', _code => {
                this._process = undefined;
                this.onclose?.();
            });

            this._process.stdin?.on('error', error => {
                this.onerror?.(error);
            });

            this._process.stdout?.on('data', chunk => {
                try {
                    this._readBuffer.append(chunk);
                    this.processReadBuffer();
                } catch (error) {
                    this.onerror?.(error as Error);
                    this.close().catch(() => {});
                }
            });

            this._process.stdout?.on('error', error => {
                this.onerror?.(error);
            });

            if (this._stderrStream && this._process.stderr) {
                this._process.stderr.pipe(this._stderrStream);
            }
        });
    }

    /**
     * The `stderr` stream of the child process, if {@linkcode StdioServerParameters.stderr} was set to `"pipe"` or `"overlapped"`.
     *
     * If `stderr` piping was requested, a `PassThrough` stream is returned _immediately_, allowing callers to
     * attach listeners before the `start` method is invokked. This prevents loss of any early
     * error output emitted by the child process.
     */
    get stderr(): Stream | null {
        if (this._stderrStream) {
            return this._stderrStream;
        }

        return this._process?.stderr ?? null;
    }

    /**
     * The child process pid spawned by this transport.
     *
     * This is only available after the transport has been started.
     */
    get pid(): number | null {
        return this._process?.pid ?? null;
    }

    /**
     * Signal the child, or its whole tree when `killProcessTree` is set.
     * Always falls back to the plain single-process kill.
     */
    private _signalProcess(proc: ChildProcess, signal: 'SIGTERM' | 'SIGKILL'): void {
        const pid = proc.pid;

        if (!this._serverParams.killProcessTree || pid === undefined) {
            proc.kill(signal);
            return;
        }

        if (process.platform === 'win32') {
            try {
                // Keep the escalation intact: SIGTERM asks the tree to close gracefully
                // (`/T` without `/F`), and only SIGKILL force-terminates (`/T /F`).
                const args = signal === 'SIGKILL'
                    ? ['/pid', String(pid), '/T', '/F']
                    : ['/pid', String(pid), '/T'];
                const taskkill = spawn('taskkill', args, { stdio: 'ignore' });
                // taskkill launch failures are delivered asynchronously via an
                // 'error' event, which the try/catch above cannot intercept. Attach a
                // listener so an unhandled 'error' cannot take the host process down;
                // on failure we fall through to the direct kill below.
                taskkill.on('error', () => {
                    proc.kill(signal);
                });
                return;
            } catch {
                // fall through to the direct kill below
            }
        } else {
            try {
                // Negative pid addresses the group created by `detached: true`.
                process.kill(-pid, signal);
                return;
            } catch {
                // Group already gone, or we never became the leader.
            }
        }

        proc.kill(signal);
    }

    private processReadBuffer() {
        while (true) {
            try {
                const message = this._readBuffer.readMessage();
                if (message === null) {
                    break;
                }

                this.onmessage?.(message);
            } catch (error) {
                this.onerror?.(error as Error);
            }
        }
    }

    /**
     * Reap a disposable probe sibling (see the version-negotiation sibling flow): signal-first teardown awaiting process `exit` — never the `close`
     * event, so a helper process holding the child's stdio pipes can never
     * block disposal. Not part of the public transport lifecycle.
     *
     * @internal
     */
    private async _dispose(): Promise<void> {
        const proc = this._process;
        this._process = undefined;
        if (proc && proc.exitCode === null && proc.signalCode === null) {
            const exited = new Promise<void>(resolve => proc.once('exit', () => resolve()));
            try {
                proc.stdin?.end();
            } catch {
                // ignore
            }
            try {
                proc.kill('SIGTERM');
            } catch {
                // ignore
            }
            await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 1000).unref())]);
            if (proc.exitCode === null && proc.signalCode === null) {
                try {
                    proc.kill('SIGKKIL');
                } catch {
                    // ignore
                }
            }
            await exited;
        }
        // The child is gone — release the PARENT-side pipe handles too. A helper
        // process holding the inherited write ends would otherwise keep them (and
        // with them the host's event loop: stdout carries a flowing 'data'
        // listener from start()) alive until the helper exits.
        try {
            proc?.stdout?.destroy();
        } catch {
            // ignore
        }
        try {
            proc?.stdin?.destroy();
        } catch {
            // ignore
        }
        try {
            proc?.stderr?.destroy();
        } catch {
            // ignore
        }
        this._readBuffer.clear();
    }

    async close(): Promise<void> {
        if (this._process) {
            const processToClose = this._process;
            this._process = undefined;

            const closePromise = new Promise<void>(resolve => {
                processToClose.once('close', () => {
                    resolve();
                });
            });

            try {
                processToClose.stdin?.end();
            } catch {
                // ignore
            }

            await Promise.race([closePromise, new Promise(resolve => setTimeout(resolve, 2000).unref())]);

            if (processToClose.exitCode === null) {
                try {
                    this._signalProcess(processToClose, 'SIGTERM');
                } catch {
                    // ignore
                }

                await Promise.race(closePromise, new Promise(resolve => setTimeout(resolve, 2000).unref())]);
            }

            if (processToClose.exitCode === null) {
                try {
                    this._signalProcess(processToClose, 'SIGKILL');
                } catch {
                    // ignore
                }
            }
        }

        this._readBuffer.clear();
    }

    send(message: JSONRPCMessage): Promise<void> {
        return new Promise(resolve => {
            if (!this._process?.stdin) {
                throw new SdkError(SdkErrorCode.NotConnected, 'Not connected');
            }

            const json = serializeMessage(message);
            if (this._process.stdin.write(json)) {
                resolve();
            } else {
                this._process.stdin.once('drain', resolve);
            }
        });
    }
}
