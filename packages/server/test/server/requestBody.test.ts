import { describe, expect, it, vi } from 'vitest';

import { createMcpHandler } from '../../src/server/createMcpHandler';
import { McpServer } from '../../src/server/mcp';
import { readRequestBody } from '../../src/server/requestBody';

function streamingPostRequest(
    chunks: Uint8Array[],
    headers?: Record<string, string>
): { request: Request; cancelled: ReturnType<typeof vi.fn> } {
    const cancelled = vi.fn();
    let index = 0;
    const body = new ReadableStream<Uint8Array>({
        pull(controller) {
            if (index < chunks.length) {
                controller.enqueue(chunks[index++]!);
            } else {
                controller.close();
            }
        },
        cancel: cancelled
    });
    const request = new Request('https://example.com/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body,
        duplex: 'half'
    } as RequestInit);
    return { request, cancelled };
}

describe('readRequestBody', () => {
    it('cancels the body stream when rejecting an oversized body', async () => {
        const chunk = new Uint8Array(64).fill(0x78);

        const streamed = streamingPostRequest([chunk, chunk]);
        expect(await readRequestBody(streamed.request, 100)).toEqual({ tooLarge: true });
        expect(streamed.cancelled).toHaveBeenCalledTimes(1);

        const declared = streamingPostRequest([chunk], { 'content-length': '200' });
        expect(await readRequestBody(declared.request, 100)).toEqual({ tooLarge: true });
        expect(declared.cancelled).toHaveBeenCalledTimes(1);
    });
});

describe('createMcpHandler', () => {
    it('cancels an unread POST body when the parsed request is rejected', async () => {
        const handler = createMcpHandler(() => new McpServer({ name: 'test', version: '1.0.0' }));
        const { request, cancelled } = streamingPostRequest([new TextEncoder().encode('{}')]);

        const response = await handler.fetch(request, { parsedBody: {} });
        expect(response.status).toBe(400);
        expect(cancelled).toHaveBeenCalledTimes(1);

        await handler.close();
    });

    it('cancels the underlying request stream when createMcpHandler rejects an oversized streaming POST', async () => {
        const handler = createMcpHandler(() => new McpServer({ name: 'test', version: '1.0.0' }), {
            maxRequestBodySize: 100
        });
        const chunks = Array.from({ length: 10 }, () => new Uint8Array(64).fill(0x78));
        const { request, cancelled } = streamingPostRequest(chunks);

        const response = await handler.fetch(request);
        expect(response.status).toBe(413);
        await vi.waitFor(() => expect(cancelled).toHaveBeenCalledTimes(1));

        const retained = streamingPostRequest(chunks);
        const clonedResponse = await handler.fetch(retained.request.clone());
        expect(clonedResponse.status).toBe(413);
        expect(retained.cancelled).not.toHaveBeenCalled();
        await retained.request.body?.cancel();
        expect(retained.cancelled).toHaveBeenCalledTimes(1);

        await handler.close();
    });
});
