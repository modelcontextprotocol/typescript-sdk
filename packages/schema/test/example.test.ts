import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { Miniflare } from 'miniflare';
import { build, type Rolldown } from 'vite';
import { expect, onTestFinished, test } from 'vitest';
import { sdkAliases } from './support/sdk.ts';

const path = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));

test('the example Worker validates tool calls in workerd', async () => {
    const [{ output }] = (await build({
        configFile: false,
        logLevel: 'error',
        resolve: { conditions: ['workerd', 'worker', 'browser'], alias: sdkAliases('Workerd') },
        build: {
            write: false,
            lib: { entry: path('../examples/worker/index.ts'), formats: ['es'] },
            rolldownOptions: { output: { codeSplitting: false } }
        }
    })) as Rolldown.RolldownOutput[];
    const worker = new Miniflare({
        cf: false,
        modules: true,
        script: output[0].code,
        compatibilityDate: '2026-03-01'
    });
    onTestFinished(() => worker.dispose());

    const client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(await worker.ready));
    onTestFinished(() => client.close());
    const call = (args: Record<string, unknown>) => client.callTool({ name: 'create_issue', arguments: args });

    const accepted = await call({ title: 'Hello', due: '2028-02-29' });
    expect(accepted.content).toEqual([{ type: 'text', text: 'Created "Hello"' }]);

    const rejected = await call({ title: 'Hello', labels: ['urgent'], due: '2027-02-29' });
    expect(rejected.isError).toBe(true);
    expect(JSON.stringify(rejected.content)).toMatch(/data\/labels\/0 .*bug.*data\/due /);
}, 60_000);
