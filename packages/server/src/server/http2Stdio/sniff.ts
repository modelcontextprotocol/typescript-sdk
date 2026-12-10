import type { Readable } from 'node:stream';

/** The RFC 9113 §3.4 client connection preface; the first byte any HTTP/2 connection carries. */
export const HTTP2_CLIENT_PREFACE = Buffer.from('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n', 'latin1');

/** Default cap on buffered bytes while the framing is still undecided. */
export const DEFAULT_SNIFF_BUFFER_LIMIT = 10 * 1024 * 1024;

/**
 * Demultiplex the first bytes of an inherited stdin between legacy newline JSON and an HTTP/2 connection.
 *
 * `node:http2` attaches to a stream eagerly and only reports a bad preface after it has already consumed the
 * bytes, so the decision has to happen here, on raw bytes, before either parser is attached (SEP `Startup
 * Negotiation`, "Server Startup"). Nothing is consumed twice: the caller detaches the demux and hands the
 * unconsumed bytes to the chosen parser.
 */
export class FramingDemux {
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
        private readonly _bufferLimit = DEFAULT_SNIFF_BUFFER_LIMIT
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

    /** A complete 24-byte client preface is buffered. */
    get prefaceReady(): boolean {
        return (
            this._pending.length >= HTTP2_CLIENT_PREFACE.length &&
            this._pending.subarray(0, HTTP2_CLIENT_PREFACE.length).equals(HTTP2_CLIENT_PREFACE)
        );
    }

    /** The buffered bytes are still a prefix of the preface (so this is not legacy traffic). */
    get looksLikePreface(): boolean {
        if (this._pending.length === 0) return false;
        const length = Math.min(this._pending.length, HTTP2_CLIENT_PREFACE.length);
        return this._pending.subarray(0, length).equals(HTTP2_CLIENT_PREFACE.subarray(0, length));
    }

    /**
     * One complete LF-terminated line, or `undefined`.
     *
     * Never consumes while the buffer is a preface candidate: a legacy JSON-RPC message starts with `{`, so a
     * leading `P` is either a preface in progress or a framing error, never a line.
     */
    takeLine(): Buffer | undefined {
        if (this._pending.length === 0 || this._pending[0] === HTTP2_CLIENT_PREFACE[0]) return undefined;
        const index = this._pending.indexOf(0x0a);
        if (index === -1) return undefined;
        const line = this._pending.subarray(0, index);
        this._pending = this._pending.subarray(index + 1);
        return line;
    }

    /** The first byte is not the preface's first byte, so this connection is legacy newline JSON. */
    get determinedLegacy(): boolean {
        return this._pending.length > 0 && this._pending[0] !== HTTP2_CLIENT_PREFACE[0];
    }

    /**
     * Resolve the framing from the bytes already buffered, waiting for the first decisive byte.
     *
     * `'failed'` means the buffer held a preface candidate for the whole deadline without completing it.
     */
    async nextFraming(timeoutMs: number): Promise<'http2' | 'legacy' | 'closed' | 'failed'> {
        const deadline = Date.now() + timeoutMs;
        for (;;) {
            if (this.prefaceReady) return 'http2';
            if (this.determinedLegacy) return 'legacy';
            if (this._ended || this._failure !== undefined) return 'closed';
            const remaining = deadline - Date.now();
            if (remaining <= 0) return 'failed';
            await this.wait(remaining);
        }
    }

    /** Wait for more bytes. Resolves `false` when the deadline expires first. */
    wait(timeoutMs: number): Promise<boolean> {
        if (this._ended || this._failure !== undefined) return Promise.resolve(false);
        return new Promise<boolean>(resolve => {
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

    /** Wait for the complete preface, bounded by `timeoutMs` from the first byte. */
    async awaitPreface(timeoutMs: number): Promise<boolean> {
        while (!this.prefaceReady) {
            if (!this.looksLikePreface || this._ended || this._failure !== undefined) return false;
            if (!(await this.wait(timeoutMs))) return false;
        }
        return true;
    }

    /** Stop reading and return every unconsumed byte, for the parser that takes over. */
    detach(): Buffer {
        if (this._detached) {
            const rest = this._pending;
            this._pending = Buffer.alloc(0);
            return rest;
        }
        this._detached = true;
        this._input.off('data', this._onData);
        this._input.off('end', this._onEnd);
        this._input.off('error', this._onError);
        const rest = this._pending;
        this._pending = Buffer.alloc(0);
        return rest;
    }

    private _wake(): void {
        for (const wake of this._waiters.splice(0)) wake();
    }
}
