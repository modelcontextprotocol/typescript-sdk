// Runs in workerd, the Cloudflare Workers runtime, without nodejs_compat.
import { fileURLToPath } from 'node:url';

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { onTestFinished } from 'vitest';

import { SchemaValidator } from '../../src/provider';
import { loadCorpus } from '../helpers';

vi.setConfig({ testTimeout: 60_000 });

const path = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));
const cases = loadCorpus().find(({ id }) => id === 'github')!.cases;
const messages = cases.map(({ schema, valid, invalid }) => {
    const validate = new SchemaValidator({ eval: false }).getValidator(schema);
    return [...valid.map(() => null), ...invalid.map(data => validate(data).errorMessage)];
});

async function start(entry: string, compatibilityDate = '2025-06-01'): Promise<URL> {
    const { outputFiles } = await build({
        entryPoints: [path(entry)],
        bundle: true,
        write: false,
        format: 'esm',
        conditions: ['workerd'],
        // Wrangler bundles with keepNames too.
        keepNames: true,
        alias: { '@modelcontextprotocol/server/_shims': path('../../../server/src/shimsWorkerd.ts') },
        define: { CASES: JSON.stringify(cases) }
    });
    const worker = new Miniflare({
        modules: [{ type: 'ESModule', path: 'worker.js', contents: outputFiles[0]!.text }],
        compatibilityDate,
        cf: false
    });
    onTestFinished(() => worker.dispose());
    return worker.ready;
}

async function probe(route: string, compatibilityDate?: string) {
    type Evals = { allowed: number; refused: number };
    const response = await fetch(new URL(route, await start('probe.ts', compatibilityDate)));
    const report = (await response.json()) as { messages: unknown; startupEvals: Evals; evals: Evals };
    expect(report.messages).toEqual(messages);
    return report;
}

test('schemas compiled in global scope get generated code by default', async () => {
    const { startupEvals, evals } = await probe('/startup');
    expect(startupEvals.allowed).toBeGreaterThan(0);
    expect(startupEvals.refused).toBe(0);
    expect(evals.allowed).toBe(startupEvals.allowed);
});

test('schemas compiled in a request work without it, and eval is tried only once', async () => {
    const { startupEvals, evals } = await probe('/request');
    expect(evals).toEqual({ allowed: startupEvals.allowed, refused: 1 });
});

test('works under a compatibility date that never allows eval', async () => {
    const { evals } = await probe('/startup', '2025-01-01');
    expect(evals).toEqual({ allowed: 0, refused: 1 });
});

test('the example Worker serves an MCP client', async () => {
    const client = new Client({ name: 'client', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(await start('../../example/worker.ts')));

    expect(await client.callTool({ name: 'greet', arguments: { name: 'Ada' } })).toMatchObject({ content: [{ text: 'Hello, Ada!' }] });
    expect(await client.callTool({ name: 'greet', arguments: { times: 0 } })).toMatchObject({
        isError: true,
        content: [{ text: expect.stringContaining("data must have required property 'name', data/times must be >= 1") }]
    });
    await client.close();
});
