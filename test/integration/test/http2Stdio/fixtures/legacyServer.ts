/**
 * Legacy newline-JSON fixture for the HTTP/2-over-stdio fallback tests.
 *
 * `LEGACY_DISCOVER_MODE` controls how `server/discover` is answered:
 * `method-not-found`, `invalid-params`, `silent` (no reply), or `incompatible` (`-32022` naming no mutual
 * revision). Every other legacy method — `initialize` and `tools/call` included — is served normally, so the
 * client must fall back to `initialize` on the same running process.
 */

/* eslint-disable unicorn/no-process-exit -- standalone spawned executable; exit codes are the behavior under test */

import { writeFileSync } from 'node:fs';
import process from 'node:process';

const mode = process.env.LEGACY_DISCOVER_MODE ?? 'method-not-found';
const pidFile = process.env.LEGACY_PID_FILE;
if (pidFile !== undefined) writeFileSync(pidFile, String(process.pid));
process.stderr.write(`[legacy] started ✓ pid=${process.pid} mode=${mode}\n`);

type RpcRequest = { id?: string | number | null; method?: string; params?: Record<string, unknown> };

function send(message: Record<string, unknown>): void {
    process.stdout.write(`${JSON.stringify(message)}\n`);
}

function respondError(id: string | number | null | undefined, code: number, message: string, data?: unknown): void {
    send({
        jsonrpc: '2.0',
        id: id ?? null,
        error: { code, message, ...(data !== undefined && { data }) }
    });
}

function handle(line: string): void {
    let message: RpcRequest;
    try {
        message = JSON.parse(line) as RpcRequest;
    } catch {
        return;
    }
    const { id, method } = message;
    if (typeof method !== 'string') return;

    if (method === 'server/discover') {
        process.stderr.write(`[legacy] ✓ discover (${mode})\n`);
        if (mode === 'silent') return;
        if (mode === 'method-not-found') {
            respondError(id, -32_601, 'Method not found');
            return;
        }
        if (mode === 'invalid-params') {
            respondError(id, -32_602, 'Invalid params');
            return;
        }
        if (mode === 'incompatible') {
            respondError(id, -32_022, 'Unsupported protocol version', {
                supported: ['2028-01-01'],
                requested: '2026-07-28'
            });
            return;
        }
        respondError(id, -32_601, 'Method not found');
        return;
    }

    if (method === 'initialize') {
        process.stderr.write('[legacy] ✓ initialize\n');
        send({
            jsonrpc: '2.0',
            id: id ?? null,
            result: {
                protocolVersion: '2025-11-25',
                capabilities: { tools: {} },
                serverInfo: { name: 'legacy-fixture', version: '1.0.0' }
            }
        });
        return;
    }

    if (method === 'tools/call') {
        const args = (message.params?.arguments ?? {}) as { text?: unknown };
        send({
            jsonrpc: '2.0',
            id: id ?? null,
            result: { content: [{ type: 'text', text: String(args.text ?? '') }] }
        });
        return;
    }

    if (id !== undefined && id !== null) respondError(id, -32_601, 'Method not found');
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
    buffer += chunk;
    for (;;) {
        const index = buffer.indexOf('\n');
        if (index === -1) break;
        const line = buffer.slice(0, index).replace(/\r$/, '');
        buffer = buffer.slice(index + 1);
        if (line.length > 0) handle(line);
    }
});
process.stdin.on('end', () => process.exit(0));
