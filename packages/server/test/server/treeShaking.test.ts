import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { BuildOptions } from 'esbuild';
import { build } from 'esbuild';
import { beforeAll, describe, expect, test } from 'vitest';

import { ensureBuilt } from '../helpers/ensureBuilt';

const pkgDir = join(dirname(fileURLToPath(import.meta.url)), '../..');

/** Bundles an app that answers two pings from the built package, then runs it. */
async function bundleAndRun(openTelemetry: boolean, options: BuildOptions) {
    const contents = `
        import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
        const handler = createMcpHandler(() => new McpServer({ name: 'app', version: '1.0.0' }, { openTelemetry: ${openTelemetry} }));
        const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
        for (const id of [1, 2]) {
            const body = JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' });
            const response = await handler.fetch(new Request('http://localhost/', { method: 'POST', headers, body }));
            console.log(await response.text());
        }`;
    const { outputFiles } = await build({
        stdin: { contents, resolveDir: pkgDir },
        bundle: true,
        format: 'esm',
        tsconfigRaw: {},
        ...options,
        write: false
    });
    const bundle = outputFiles[0]!.text;
    const { stdout, stderr } = spawnSync(process.execPath, ['--input-type=module'], { input: bundle, encoding: 'utf8' });
    expect(stdout.match(/"result":/g) ?? [], stderr).toHaveLength(2);
    return {
        hasApi: bundle.includes('@opentelemetry/api'),
        hasInstrumentation: bundle.includes('mcp.server.operation.duration'),
        warnings: stderr.match(/MCP_NO_OTEL/g)?.length ?? 0
    };
}

beforeAll(async () => {
    await ensureBuilt(join(pkgDir, '../core'));
    await ensureBuilt(pkgDir);
}, 180_000);

describe.each<[string, BuildOptions]>([
    ['Node', { platform: 'node' }],
    ['Workers', { platform: 'browser', conditions: ['workerd'] }]
])('MCP_NO_OTEL (built dist, bundled for %s with esbuild)', { timeout: 30_000 }, (_name, target) => {
    const flagged = { ...target, define: { MCP_NO_OTEL: 'true' } };

    test('drops OpenTelemetry', async () => {
        expect(await bundleAndRun(false, flagged)).toEqual({ hasApi: false, hasInstrumentation: false, warnings: 0 });
    });

    test('overrides openTelemetry: true with one warning', async () => {
        expect(await bundleAndRun(true, flagged)).toEqual({ hasApi: false, hasInstrumentation: false, warnings: 1 });
    });

    test.each<Record<string, string>>([{}, { MCP_NO_OTEL: 'false' }])('keeps OpenTelemetry with define %j', async define => {
        expect(await bundleAndRun(true, { ...target, define })).toEqual({ hasApi: true, hasInstrumentation: true, warnings: 0 });
    });
});
