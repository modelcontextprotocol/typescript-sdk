/**
 * Bun integration test for the HTTP/2-over-stdio transport.
 *
 * Run with: bun test test/http2Stdio/bun.test.ts
 */
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/client';
import { Http2StdioClientTransport } from '@modelcontextprotocol/client/http2Stdio';
// eslint-disable-next-line import/no-unresolved
import { afterAll, describe, expect, it } from 'bun:test';

const serverPath = fileURLToPath(new URL('fixtures/server.ts', import.meta.url));

describe('HTTP/2 over stdio on Bun', () => {
    const transport = new Http2StdioClientTransport({
        command: process.execPath,
        args: [serverPath],
        stderr: 'pipe',
        settingsTimeoutMs: 15_000
    });
    const client = new Client(
        { name: 'bun-http2-client', version: '1.0.0' },
        { versionNegotiation: { mode: 'auto' }, supportedProtocolVersions: ['2027-03-30', '2026-07-28', '2025-11-25'] }
    );

    afterAll(async () => {
        await client.close();
    });

    it('serves a tools/call round trip over HTTP/2 streams', async () => {
        await client.connect(transport);

        const result = await client.callTool({ name: 'echo', arguments: { text: 'hello from bun' } });
        expect(result.content).toEqual([{ type: 'text', text: 'hello from bun' }]);
    });

    it('cancels one stream and keeps the session usable', async () => {
        const controller = new AbortController();
        // The fixture emits progress once the request is in flight, so cancellation needs no timer.
        const parked = client.callTool(
            { name: 'park', arguments: {} },
            { signal: controller.signal, onprogress: () => controller.abort() }
        );
        await expect(parked).rejects.toBeTruthy();

        const after = await client.callTool({ name: 'echo', arguments: { text: 'still alive' } });
        expect(after.content).toEqual([{ type: 'text', text: 'still alive' }]);
    });

    it('exits cleanly when the transport closes stdin', async () => {
        expect(typeof transport.getPid()).toBe('number');
        await client.close();
        expect(transport.getPid()).toBeUndefined();
    });
});
