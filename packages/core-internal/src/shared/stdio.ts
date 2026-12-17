import type { JSONRPCMessage } from '../types/index';
import { JSONRPCMessageSchema } from '../types/index';

export const STDIO_DEFAULT_MAX_BUFFER_SIZE = 10 * 1024 * 1024;

/**
 * Buffers a continuous stdio stream into discrete JSON-RPC messages.
 */
export class ReadBuffer {
    // Holds `_length` unread bytes, then spare capacity. The first `_scanned` bytes have no newline.
    private _buffer?: Buffer;
    private _length = 0;
    private _scanned = 0;
    private _maxBufferSize: number;

    constructor(options?: { maxBufferSize?: number }) {
        this._maxBufferSize = options?.maxBufferSize ?? STDIO_DEFAULT_MAX_BUFFER_SIZE;
    }

    append(chunk: Buffer | string): void {
        if (typeof chunk === 'string') {
            chunk = Buffer.from(chunk, 'utf8');
        } else if (!ArrayBuffer.isView(chunk)) {
            throw new TypeError('ReadBuffer expects Buffer or string chunks');
        }
        const newSize = this._length + chunk.length;
        if (newSize > this._maxBufferSize) {
            this.clear();
            throw new Error(`ReadBuffer exceeded maximum size of ${this._maxBufferSize} bytes`);
        }
        if (!this._buffer || newSize > this._buffer.length) {
            const grown = Buffer.allocUnsafe(Math.max(newSize, 2 * this._length));
            this._buffer?.copy(grown, 0, 0, this._length);
            this._buffer = grown;
        }
        this._buffer.set(chunk, this._length);
        this._length = newSize;
    }

    readMessage(): JSONRPCMessage | null {
        while (this._buffer) {
            // Search a view of the new bytes, because indexOf() overflows past 2 GiB.
            const offset = this._buffer.subarray(this._scanned, this._length).indexOf('\n');
            if (offset === -1) {
                this._scanned = this._length;
                return null;
            }

            const index = this._scanned + offset;
            const bytes = this._buffer;
            this._length -= index + 1;
            this._scanned = 0;
            this._buffer = this._length > 0 ? this._buffer.subarray(index + 1) : undefined;

            // Decode after advancing, so a line too long for a string throws only once.
            const line = bytes.toString('utf8', 0, index).replace(/\r$/, '');

            try {
                return deserializeMessage(line);
            } catch (error) {
                // Skip non-JSON lines (e.g., debug output from hot-reload tools like
                // tsx or nodemon that write to stdout). Schema validation errors still
                // throw so malformed-but-valid-JSON messages surface via onerror.
                if (error instanceof SyntaxError) {
                    continue;
                }
                throw error;
            }
        }
        return null;
    }

    clear(): void {
        this._buffer = undefined;
        this._length = 0;
        this._scanned = 0;
    }
}

export function deserializeMessage(line: string): JSONRPCMessage {
    return JSONRPCMessageSchema.parse(JSON.parse(line));
}

export function serializeMessage(message: JSONRPCMessage): string {
    return JSON.stringify(message) + '\n';
}
