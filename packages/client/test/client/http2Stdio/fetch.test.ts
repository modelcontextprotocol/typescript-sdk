import { once } from 'node:events';
import http2 from 'node:http2';
import { PassThrough } from 'node:stream';

import { afterEach, describe, expect, it } from 'vitest';

import { createPipeFetch } from '../../../src/client/http2Stdio/fetch';
import { createPipeDuplex, MCP_STDIO_ORIGIN } from '../../../src/client/http2Stdio/pipe';

type Harness = {
    session: http2.ClientHttp2Session;
    /** Resolves with the `rstCode` of the next reset stream. */
    nextReset(): Promise<number>;
    /** Ends the server-to-client pipe, simulating unexpected `stdout` EOF. */
    endServerOutput(): void;
    close(): Promise<void>;
};

/** An in-process HTTP/2 server on one end of a pipe duplex, and our fetch on the other. */
async function harness(
    onRequest: (stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders) => boolean | void
): Promise<Harness> {
    const clientToServer = new PassThrough();
    const serverToClient = new PassThrough();
    const resetWaiters: Array<(code: number) => void> = [];

    const server = http2.createServer({ settings: { enablePush: false } });
    server.on('stream', (stream, headers) => {
        stream.once('close', () => {
            if (!stream.rstCode) return;
            for (const waiter of resetWaiters.splice(0)) waiter(stream.rstCode);
        });
        onRequest(stream, headers);
    });

    const clientEnd = createPipeDuplex({ input: serverToClient, output: clientToServer });
    const serverEnd = createPipeDuplex({ input: clientToServer, output: serverToClient });
    server.emit('connection', serverEnd);

    const session = http2.connect(MCP_STDIO_ORIGIN, { createConnection: () => clientEnd, settings: { enablePush: false } });
    await once(session, 'remoteSettings');

    return {
        session,
        nextReset: () => new Promise<number>(resolve => resetWaiters.push(resolve)),
        endServerOutput() {
            serverToClient.end();
        },
        async close() {
            session.close();
            server.close();
        }
    };
}

describe('createPipeFetch', () => {
    const open: Harness[] = [];
    afterEach(async () => {
        await Promise.all(open.splice(0).map(async current => current.close()));
    });

    it('carries one POST per stream and returns the response', async () => {
        const current = await harness((stream, headers) => {
            let body = '';
            stream.on('data', chunk => (body += chunk));
            stream.on('end', () => {
                stream.respond({ ':status': 200, 'content-type': 'application/json', 'x-echo-method': String(headers[':method']) });
                stream.end(JSON.stringify({ received: body }));
            });
        });
        open.push(current);

        const response = await createPipeFetch(current.session)(MCP_STDIO_ORIGIN, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'mcp-method': 'tools/call' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call' })
        });

        expect(response.status).toBe(200);
        expect(response.headers.get('x-echo-method')).toBe('POST');
        expect(await response.json()).toEqual({ received: '{"jsonrpc":"2.0","id":1,"method":"tools/call"}' });
    });

    it('exposes an SSE body as a readable stream', async () => {
        const current = await harness(stream => {
            stream.respond({ ':status': 200, 'content-type': 'text/event-stream' });
            stream.write('data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":1}}\n\n');
            stream.end('data: {"jsonrpc":"2.0","id":2,"result":{"ok":true}}\n\n');
        });
        open.push(current);

        const response = await createPipeFetch(current.session)(MCP_STDIO_ORIGIN, {
            method: 'POST',
            headers: { accept: 'application/json, text/event-stream' },
            body: '{}'
        });

        expect(response.headers.get('content-type')).toBe('text/event-stream');
        const reader = response.body!.getReader();
        const decoder = new TextDecoder();
        let text = '';
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            text += decoder.decode(value, { stream: true });
        }
        expect(text).toContain('notifications/progress');
        expect(text).toContain('"result":{"ok":true}');
    });

    it('cancels with RST_STREAM(CANCEL) and leaves the session usable', async () => {
        const current = await harness((stream, headers) => {
            if (headers['mcp-method'] === 'park') {
                stream.respond({ ':status': 200, 'content-type': 'text/event-stream' });
                stream.write('data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":1}}\n\n');
                return;
            }
            stream.respond({ ':status': 200, 'content-type': 'application/json' });
            stream.end('{"jsonrpc":"2.0","id":9,"result":{"ok":true}}');
        });
        open.push(current);

        const fetchOverPipes = createPipeFetch(current.session);
        const controller = new AbortController();
        const response = await fetchOverPipes(MCP_STDIO_ORIGIN, {
            method: 'POST',
            headers: { 'mcp-method': 'park' },
            body: '{}',
            signal: controller.signal
        });

        const reader = response.body!.getReader();
        await reader.read();
        const reset = current.nextReset();
        controller.abort();
        // The body ends when the stream is reset; the reset itself is the cancellation signal.
        await reader.read();
        expect(await reset).toBe(http2.constants.NGHTTP2_CANCEL);

        const after = await fetchOverPipes(MCP_STDIO_ORIGIN, { method: 'POST', headers: { 'mcp-method': 'tools/call' }, body: '{}' });
        expect(after.status).toBe(200);
        expect(await after.json()).toEqual({ jsonrpc: '2.0', id: 9, result: { ok: true } });
    });

    it('does not replay a request after a GOAWAY naming it unprocessed', async () => {
        let requests = 0;
        let requestSeen!: () => void;
        const seen = new Promise<void>(resolve => {
            requestSeen = resolve;
        });
        const current = await harness(() => {
            requests += 1;
            requestSeen();
        });
        open.push(current);

        const pending = createPipeFetch(current.session)(MCP_STDIO_ORIGIN, {
            method: 'POST',
            headers: { 'mcp-method': 'tools/call' },
            body: '{}'
        });
        await seen;
        // Node's server-side `goaway` API clamps an explicit 0 to the highest opened stream; emit the frame's
        // observed effect directly so the client handler for last_stream_id < stream.id is exercised.
        current.session.emit('goaway', http2.constants.NGHTTP2_NO_ERROR, 0);

        await expect(pending).rejects.toThrow(/GOAWAY/);
        expect(requests).toBe(1);
    });

    it('completes a stream at or below the GOAWAY last_stream_id', async () => {
        const current = await harness(stream => {
            stream.session?.goaway(http2.constants.NGHTTP2_NO_ERROR, stream.id);
            stream.respond({ ':status': 200, 'content-type': 'application/json' });
            stream.end('{"jsonrpc":"2.0","id":1,"result":{"ok":true}}');
        });
        open.push(current);

        const response = await createPipeFetch(current.session)(MCP_STDIO_ORIGIN, {
            method: 'POST',
            headers: { 'mcp-method': 'tools/call' },
            body: '{}'
        });
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ jsonrpc: '2.0', id: 1, result: { ok: true } });
    });

    it('does not replay a request the server refuses with REFUSED_STREAM', async () => {
        let requests = 0;
        const current = await harness(stream => {
            requests += 1;
            stream.on('error', () => {});
            stream.close(http2.constants.NGHTTP2_REFUSED_STREAM);
        });
        open.push(current);

        await expect(
            createPipeFetch(current.session)(MCP_STDIO_ORIGIN, {
                method: 'POST',
                headers: { 'mcp-method': 'tools/call' },
                body: '{}'
            })
        ).rejects.toThrow();
        expect(requests).toBe(1);
    });

    it('does not replay a request when stdout ends unexpectedly', async () => {
        let requests = 0;
        let requestSeen!: () => void;
        const seen = new Promise<void>(resolve => {
            requestSeen = resolve;
        });
        const current = await harness(() => {
            requests += 1;
            requestSeen();
        });
        open.push(current);

        const pending = createPipeFetch(current.session)(MCP_STDIO_ORIGIN, {
            method: 'POST',
            headers: { 'mcp-method': 'tools/call' },
            body: '{}'
        });
        await seen;
        current.endServerOutput();

        await expect(pending).rejects.toThrow();
        expect(requests).toBe(1);
    });

    it('rejects a request outside the pipe origin', async () => {
        const current = await harness(stream => {
            stream.respond({ ':status': 200 });
            stream.end();
        });
        open.push(current);

        await expect(createPipeFetch(current.session)('http://example.com/', { method: 'POST' })).rejects.toThrow(
            /only http:\/\/mcp\.stdio\.invalid/
        );
    });
});

describe('createPipeDuplex', () => {
    it('forwards bytes in both directions and ends with the input', async () => {
        const input = new PassThrough();
        const output = new PassThrough();
        const duplex = createPipeDuplex({ input, output });

        const written = once(output, 'data');
        duplex.write('ping');
        const [writtenChunk] = await written;
        expect(String(writtenChunk)).toBe('ping');

        const read = once(duplex, 'data');
        input.write('pong');
        const [readChunk] = await read;
        expect(String(readChunk)).toBe('pong');

        const ended = once(duplex, 'end');
        input.end();
        await ended;
        duplex.destroy();
    });
});
