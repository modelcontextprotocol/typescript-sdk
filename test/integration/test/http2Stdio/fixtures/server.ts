/**
 * Runtime fixture: a minimal HTTP/2-over-stdio server for the Bun and Deno integration tests.
 *
 * Serves on the inherited stdin/stdout and exits when stdin closes, so the parent test asserts clean teardown.
 */

/* eslint-disable unicorn/no-process-exit -- standalone spawned executable; exit codes are the behavior under test */

import { appendFileSync } from 'node:fs';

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

        server.registerTool(
            'floodStderr',
            { inputSchema: z.object({ lines: z.number().int().positive().optional() }) },
            async ({ lines = 96 }) => {
                const line = `[fixture] ${'✓'.repeat(1024)} 完了\n`;
                for (let i = 0; i < lines; i++) {
                    await new Promise<void>(resolve => process.stderr.write(`${i} ${line}`, () => resolve()));
                }
                return { content: [{ type: 'text', text: `wrote ${lines}` }] };
            }
        );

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

        server.registerTool('crash', { inputSchema: z.object({}) }, async () => {
            const countFile = process.env.CRASH_COUNT_FILE;
            if (countFile !== undefined) appendFileSync(countFile, '1\n');
            process.exit(7);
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
