/** The client fixture for the `sep-3371-client-extension-points` scenario. */
import type { ClientExtension, ClientExtensionContext, RequestOptions } from '@modelcontextprotocol/client';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import * as z from 'zod/v4';

import { aroundNotification, aroundRequest, ECHO, EVENT, events, INNER, log, OUTER, REPORT, seeded, TextSchema, TOOL } from './shared';

const peerSettings = (client: Client) => client.getServerCapabilities()?.extensions?.[OUTER];

function addLayer(target: Pick<ClientExtensionContext, 'useOutgoing' | 'useNotification'>, client: Client, layer: string): void {
    for (const method of [EVENT, 'notifications/progress']) {
        target.useNotification(method, (notification, _ctx, next) => aroundNotification(layer, notification, next));
    }
    for (const method of [ECHO, 'tools/call']) {
        target.useOutgoing(method, (request, _ctx, next) => aroundRequest(layer, request, peerSettings(client), next));
    }
}

const outcome = (pending: Promise<unknown>) =>
    pending.then(
        result => ({ result }),
        error => ({ error: { code: error.code, message: error.message, data: error.data } })
    );

export async function runExtensionPointsClient(serverUrl: string): Promise<void> {
    let onHeld: (() => void) | undefined;
    const outer: ClientExtension = {
        id: OUTER,
        setup(ctx) {
            ctx.capability({ level: 1 });
            addLayer(ctx, ctx.client, 'outer-1');
            addLayer(ctx, ctx.client, 'outer-2');
        }
    };
    const inner: ClientExtension = {
        id: INNER,
        setup(ctx) {
            ctx.capability({ level: 2 });
            addLayer(ctx, ctx.client, 'inner');
            ctx.setNotificationHandler(EVENT, { params: TextSchema }, params => {
                events.push(params);
                if (params.text === 'held') onHeld?.();
            });
        }
    };
    const client = new Client(
        { name: 'test-client', version: '1.0.0' },
        { extensions: [outer, inner], versionNegotiation: { mode: 'auto' } }
    );
    addLayer(client, client, 'app');
    await client.connect(new StreamableHTTPClientTransport(new URL(serverUrl)));

    const echo = (text: string, options?: RequestOptions) =>
        outcome(client.request({ method: ECHO, params: seeded({ text }) }, TextSchema, options));
    const callTool = (text: string) => outcome(client.callTool(seeded({ name: TOOL, arguments: { text } })));

    const outcomes: Record<string, unknown> = {};
    for (const text of ['hello', 'rewrite', 'early', 'fail']) outcomes[text] = await echo(text);
    outcomes.stream = await echo('stream', { onprogress: () => {} });
    outcomes.tool = await callTool('hello');
    await callTool('ask');
    for (const text of ['suppress', 'hello']) await outcome(client.notification({ method: EVENT, params: seeded({ text }) }));

    const cancel = new AbortController();
    const held = new Promise<'held'>(resolve => (onHeld = () => resolve('held')));
    const hold = echo('hold', { signal: cancel.signal });
    if ((await Promise.race([held, hold])) === 'held') {
        await echo('ack');
        cancel.abort();
    }
    await hold;
    // Cancelling returns to the caller before the layers have unwound.
    await new Promise(resolve => setTimeout(resolve, 100));

    await client.request({ method: REPORT, params: { outcomes, log: [...log], events, peerSettings: peerSettings(client) } }, z.object({}));
    await client.close();
}
