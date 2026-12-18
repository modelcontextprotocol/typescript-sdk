import type { Readable, Writable } from 'node:stream';
import { Duplex } from 'node:stream';

/**
 * Present a pair of inherited pipes as the socket-shaped duplex `node:http2` requires.
 *
 * Duplicated from the client package on purpose: neither `@modelcontextprotocol/server` nor
 * `@modelcontextprotocol/client` depends on the other, and `core-internal` is bundled into both with a
 * runtime-neutral root, so it cannot carry `node:stream` code.
 */
export function createPipeDuplex(input: Readable, output: Writable): Duplex {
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
