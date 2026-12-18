/**
 * Lifecycle fixture: on `stdin` EOF it floods piped `stderr` (multi-byte UTF-8, larger than an OS pipe buffer),
 * then records a marker and exits 0. A client that drains `stderr` through exit lets every write callback fire
 * and the marker appear; a client that stops reading stalls here.
 */

/* eslint-disable unicorn/no-process-exit -- standalone spawned executable; exit codes are the behavior under test */

import { writeFileSync } from 'node:fs';
import process from 'node:process';

import { McpServer } from '@modelcontextprotocol/server';
import { serveHttp2Stdio } from '@modelcontextprotocol/server/http2Stdio';
import { z } from 'zod/v4';

const marker = process.env.DRAIN_MARKER_FILE;

const connection = await serveHttp2Stdio(
    () => {
        const server = new McpServer({ name: 'drain-fixture', version: '1.0.0' });
        server.registerTool('echo', { inputSchema: z.object({ text: z.string() }) }, async ({ text }) => ({
            content: [{ type: 'text', text }]
        }));
        return server;
    },
    { onerror: () => {} }
);

process.stdin.once('end', async () => {
    const line = `${'✓'.repeat(2048)}\n`;
    for (let i = 0; i < 24; i++) {
        await new Promise<void>(resolve => process.stderr.write(line, () => resolve()));
    }
    if (marker !== undefined) writeFileSync(marker, 'drained');
    await connection.close();
    process.exit(0);
});
