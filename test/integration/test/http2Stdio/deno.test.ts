/**
 * Deno integration test for the HTTP/2-over-stdio transport.
 *
 * Run with: deno test --no-check --allow-net --allow-read --allow-env --allow-run test/http2Stdio/deno.test.ts
 */
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/client';
import { Http2StdioClientTransport } from '@modelcontextprotocol/client/http2Stdio';

const serverPath = fileURLToPath(new URL('fixtures/server.ts', import.meta.url));

Deno.test({
    name: 'HTTP/2 over stdio serves tool calls on Deno',
    sanitizeOps: false,
    sanitizeResources: false,
    async fn() {
        const transport = new Http2StdioClientTransport({
            // The child must run under the same runtime, with permissions to serve on the pipes.
            command: Deno.execPath(),
            args: ['run', '--allow-all', serverPath],
            stderr: 'pipe',
            settingsTimeoutMs: 15_000
        });
        const client = new Client(
            { name: 'deno-http2-client', version: '1.0.0' },
            { versionNegotiation: { mode: 'auto' }, supportedProtocolVersions: ['2027-03-30', '2026-07-28', '2025-11-25'] }
        );

        try {
            await client.connect(transport);

            const echo = await client.callTool({ name: 'echo', arguments: { text: 'hello from deno' } });
            assert.deepStrictEqual(echo.content, [{ type: 'text', text: 'hello from deno' }]);

            const controller = new AbortController();
            // The fixture emits progress once the request is in flight, so cancellation needs no timer.
            const parked = client.callTool(
                { name: 'park', arguments: {} },
                { signal: controller.signal, onprogress: () => controller.abort() }
            );
            await assert.rejects(parked);

            const after = await client.callTool({ name: 'echo', arguments: { text: 'still alive' } });
            assert.deepStrictEqual(after.content, [{ type: 'text', text: 'still alive' }]);

            assert.equal(typeof transport.getPid(), 'number');
        } finally {
            await client.close();
        }

        assert.equal(transport.getPid(), undefined);
    }
});
