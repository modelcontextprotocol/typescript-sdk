import { PassThrough } from 'node:stream';

import { describe, expect, it } from 'vitest';

import { FramingDemux, HTTP2_CLIENT_PREFACE } from '../../../src/server/http2Stdio/sniff';

describe('FramingDemux', () => {
    it('treats a legacy JSON first byte as legacy immediately', async () => {
        const input = new PassThrough();
        const demux = new FramingDemux(input);
        input.write('{"jsonrpc":"2.0","id":1,"method":"ping"}\n');

        expect(await demux.nextFraming(1000)).toBe('legacy');
        expect(demux.takeLine()?.toString('utf8')).toBe('{"jsonrpc":"2.0","id":1,"method":"ping"}');
        demux.detach();
    });

    it('waits for a preface that arrives in fragments', async () => {
        const input = new PassThrough();
        const demux = new FramingDemux(input);

        input.write(HTTP2_CLIENT_PREFACE.subarray(0, 9));
        await demux.wait(1000);
        expect(demux.prefaceReady).toBe(false);
        expect(await demux.nextFraming(20)).toBe('failed');

        input.write(HTTP2_CLIENT_PREFACE.subarray(9));
        expect(demux.prefaceReady).toBe(true);
        expect(demux.detach().equals(HTTP2_CLIENT_PREFACE)).toBe(true);
    });

    it.each(Array.from({ length: 23 }, (_, index) => index + 1))('accepts a preface split at offset %i', async offset => {
        const input = new PassThrough();
        const demux = new FramingDemux(input);

        input.write(HTTP2_CLIENT_PREFACE.subarray(0, offset));
        await Promise.resolve();
        expect(demux.prefaceReady).toBe(false);

        input.write(HTTP2_CLIENT_PREFACE.subarray(offset));
        await Promise.resolve();
        expect(demux.prefaceReady).toBe(true);
        expect(demux.detach().equals(HTTP2_CLIENT_PREFACE)).toBe(true);
    });

    it('splits coalesced legacy-plus-preface bytes without losing either', async () => {
        const input = new PassThrough();
        const demux = new FramingDemux(input);
        const line = '{"jsonrpc":"2.0","id":1,"method":"ping"}\n';
        const prefix = Buffer.concat([Buffer.from(line, 'utf8'), HTTP2_CLIENT_PREFACE, Buffer.from([0, 0, 0])]);
        input.write(prefix);

        expect(await demux.nextFraming(1000)).toBe('legacy');
        expect(demux.takeLine()?.toString('utf8')).toBe(line.trimEnd());
        expect(await demux.nextFraming(1000)).toBe('http2');
        expect(demux.detach().equals(Buffer.concat([HTTP2_CLIENT_PREFACE, Buffer.from([0, 0, 0])]))).toBe(true);
    });

    it('does not consume a preface as a line', async () => {
        const input = new PassThrough();
        const demux = new FramingDemux(input);
        input.write(HTTP2_CLIENT_PREFACE.subarray(0, 12));
        expect(demux.takeLine()).toBeUndefined();
        demux.detach();
    });

    it('fails instead of guessing when a preface candidate never completes', async () => {
        const input = new PassThrough();
        const demux = new FramingDemux(input);
        input.write('PRI * HTTP/2.0\r\n');
        expect(await demux.nextFraming(30)).toBe('failed');
        demux.detach();
    });

    it('closes when the pipe ends before any framing decision', async () => {
        const input = new PassThrough();
        const demux = new FramingDemux(input);
        input.end();
        expect(await demux.nextFraming(1000)).toBe('closed');
    });
});
