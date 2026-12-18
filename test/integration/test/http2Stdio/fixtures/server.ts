/**
 * Runtime fixture: a minimal HTTP/2-over-stdio server for the Bun and Deno integration tests.
 *
 * Serves on the inherited stdin/stdout and exits when stdin closes, so the parent test asserts clean teardown.
 */

/* eslint-disable unicorn/no-process-exit -- standalone spawned executable; exit codes are the behavior under test */

import { McpServer } from '@modelcontextprotocol/server';
import { serveHttp2Stdio } from '@modelcontextprotocol/server/http2Stdio';
import { z } from 'zod/v4';

process.stderr.write('[fixture] ✓ 启动 — serving HTTP/2 over stdio 完了\n');

const connectionRef: { close?: () => Promise<void> } = {};

const connection = await serveHttp2Stdio(
    () => {
        const server = new McpServer({ name: 'http2-stdio-runtime-fixture', version: '1.0.0' });

        server.registerTool('echo', { inputSchema: z.object({ text: z.string() }) }, async ({ text }) => {
            process.stderr.write(`[fixture] ✓ echo — 完了 (${text.length})\n`);
            return { content: [{ type: 'text', text }] };
        });

        server.registerTool('park', { inputSchema: z.object({}) }, async (_args, ctx) => {
            // Announce that the request is in flight so the client can cancel without a timer.
            await ctx.mcpReq.notify({
                method: 'notifications/progress',
                params: { progressToken: ctx.mcpReq._meta?.progressToken, progress: 1 }
            });
            await new Promise<void>(resolve => {
                if (ctx.mcpReq.signal.aborted) return resolve();
                ctx.mcpReq.signal.addEventListener('abort', () => resolve(), { once: true });
            });
            process.stderr.write('[fixture] park aborted\n');
            return { content: [{ type: 'text', text: 'aborted' }] };
        });

        server.registerTool('gracefulClose', { inputSchema: z.object({}) }, async () => {
            setImmediate(() => {
                void connectionRef.close?.();
            });
            return { content: [{ type: 'text', text: 'closing' }] };
        });

        return server;
    },
    { onerror: error => process.stderr.write(`[fixture] error: ${error.stack ?? error.message}\n`) }
);
connectionRef.close = () => connection.close();

process.stdin.once('end', async () => {
    await connection.close();
    process.exit(0);
});
