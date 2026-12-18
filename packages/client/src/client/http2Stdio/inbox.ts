import type { Readable } from 'node:stream';

/** Default cap on bytes buffered before the framing decision is made. */
export const DEFAULT_INBOX_LIMIT = 10 * 1024 * 1024;

export type InboxEvent = { kind: 'line'; line: Buffer } | { kind: 'timeout' } | { kind: 'closed' };

/**
 * Raw byte inbox for the client end of the pipes.
 *
 * Framing negotiation needs the bytes *before* a parser owns them and needs to hand the unread remainder to
 * whichever parser wins, so neither `ReadBuffer` nor `node:http2` may attach first. This holds the raw bytes,
 * hands out lines, and returns the remainder on detach.
 */
export class PipeInbox {
    private _pending: Buffer = Buffer.alloc(0);
    private _ended = false;
    private _failure: Error | undefined;
    private _waiters: Array<() => void> = [];
    private _detached = false;
    private readonly _onData: (chunk: Buffer) => void;
    private readonly _onEnd: () => void;
    private readonly _onError: (error: Error) => void;

    constructor(
        private readonly _input: Readable,
        private readonly _bufferLimit = DEFAULT_INBOX_LIMIT
    ) {
        this._onData = (chunk: Buffer) => {
            if (this._failure !== undefined) return;
            if (this._pending.length + chunk.length > this._bufferLimit) {
                this._failure = new Error(`Framing negotiation buffer exceeded ${this._bufferLimit} bytes.`);
                this._wake();
                return;
            }
            this._pending = this._pending.length === 0 ? chunk : Buffer.concat([this._pending, chunk]);
            this._wake();
        };
        this._onEnd = () => {
            this._ended = true;
            this._wake();
        };
        this._onError = (error: Error) => {
            this._failure = error;
            this._wake();
        };
        _input.on('data', this._onData);
        _input.once('end', this._onEnd);
        _input.once('error', this._onError);
    }

    get ended(): boolean {
        return this._ended;
    }

    get failure(): Error | undefined {
        return this._failure;
    }

    get buffered(): number {
        return this._pending.length;
    }

    /** The next complete LF-terminated line, if one is buffered. */
    takeLine(): Buffer | undefined {
        const index = this._pending.indexOf(0x0a);
        if (index === -1) return undefined;
        const line = this._pending.subarray(0, index);
        this._pending = this._pending.subarray(index + 1);
        return line;
    }

    /** Wait for one line, a deadline, or end of stream. Without `timeoutMs`, waits until a line or end. */
    async readEvent(timeoutMs?: number): Promise<InboxEvent> {
        const deadline = timeoutMs === undefined ? undefined : Date.now() + timeoutMs;
        for (;;) {
            const line = this.takeLine();
            if (line !== undefined) return { kind: 'line', line };
            if (this._failure !== undefined) throw this._failure;
            if (this._ended) return { kind: 'closed' };
            if (deadline === undefined) {
                await this.wait();
            } else {
                const remaining = deadline - Date.now();
                if (remaining <= 0) return { kind: 'timeout' };
                if (!(await this.wait(remaining))) return { kind: 'timeout' };
            }
        }
    }

    /** Wait for more bytes. Resolves `false` when the deadline expires first. */
    wait(timeoutMs?: number): Promise<boolean> {
        if (this._ended || this._failure !== undefined) return Promise.resolve(false);
        return new Promise<boolean>(resolve => {
            if (timeoutMs === undefined) {
                this._waiters.push(() => resolve(true));
                return;
            }
            let settled = false;
            const wake = () => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolve(true);
            };
            const timer = setTimeout(() => {
                if (settled) return;
                settled = true;
                const index = this._waiters.indexOf(wake);
                if (index !== -1) this._waiters.splice(index, 1);
                resolve(false);
            }, timeoutMs);
            this._waiters.push(wake);
        });
    }

    /** Stop reading and return every unconsumed byte, for the parser that takes over. */
    detach(): Buffer {
        if (!this._detached) {
            this._detached = true;
            this._input.off('data', this._onData);
            this._input.off('end', this._onEnd);
            this._input.off('error', this._onError);
        }
        const rest = this._pending;
        this._pending = Buffer.alloc(0);
        return rest;
    }

    private _wake(): void {
        for (const wake of this._waiters.splice(0)) wake();
    }
}
