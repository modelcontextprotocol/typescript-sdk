import type { Readable, Writable } from 'node:stream';
import { Duplex } from 'node:stream';

/**
 * Fixed request authority for the pipe profile (SEP `HTTP/2 Pipe Profile`, item 6).
 *
 * It names the request target and must never resolve: there is no listener behind it.
 */
export const MCP_STDIO_ORIGIN = 'http://mcp.stdio.invalid/';

/** The two ends of a spawned process's inherited pipes. */
export type PipeEnds = {
    readonly input: Readable;
    readonly output: Writable;
};

/**
 * Present a pair of inherited pipes as the socket-shaped duplex `node:http2` requires.
 *
 * `http2.connect({ createConnection })` and the `'connection'` event of an `http2.Server` both want a
 * `net.Socket`. They only use the `Duplex` surface plus a handful of socket methods, supplied here as no-ops.
 */
export function createPipeDuplex({ input, output }: PipeEnds): Duplex {
    const duplex = new Duplex({
        read() {
            input.resume();
        },
        write(chunk: Buffer, _encoding, callback) {
            output.write(chunk, callback);
        },
        final(callback) {
            if (output.writableEnded || output.destroyed) {
                callback();
                return;
            }
            output.end(callback);
        },
        destroy(error, callback) {
            input.destroy();
            output.destroy();
            callback(error);
        }
    });

    input.on('data', (chunk: Buffer) => {
        if (!duplex.push(chunk)) input.pause();
    });
    input.once('end', () => {
        if (!duplex.destroyed) duplex.push(null);
    });
    input.on('error', error => duplex.destroy(error));
    output.on('error', error => duplex.destroy(error));

    return Object.assign(duplex, {
        connecting: false,
        remoteAddress: 'pipe',
        localAddress: 'pipe',
        setNoDelay: () => {},
        setKeepAlive: () => {},
        setTimeout: () => {},
        ref: () => {},
        unref: () => {},
        address: () => ({ address: 'pipe', family: 'pipe', port: 0 })
    });
}
