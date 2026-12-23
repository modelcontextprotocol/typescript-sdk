import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { Miniflare } from 'miniflare';
import { expect, onTestFinished, test } from 'vitest';
import { bundle } from './support/bundle';

test('the example Worker validates tool calls in workerd', async () => {
    const worker = new Miniflare({
        cf: false,
        modules: true,
        script: await bundle('../examples/worker/index.ts'),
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
