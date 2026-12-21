// The SDK's client against a host that builds a new EventsExtension for every request, emit and job.
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { EventsClientExtension } from '@modelcontextprotocol/client/ext/events';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { EventsExtension, InMemoryEventsStorage } from '@modelcontextprotocol/server/ext/events';
import { expect, it, vi } from 'vitest';
import * as z from 'zod/v4';

it.each(['poll', 'push', 'webhook'] as const)('delivers by %s through shared storage alone', async delivery => {
    const storage = new InMemoryEventsStorage();
    const subscriber = new EventsClientExtension({ pollIntervalFloorMs: 10, webhook: { url: 'https://hooks.example.com/events' } });
    const receive = subscriber.createWebhookHandler();
    const problem = vi.fn();
    const instance = () => {
        const events: EventsExtension = new EventsExtension({
            storage,
            schedule: (job, delayMs) => {
                setTimeout(() => instance().events.deliver(job).catch(problem), delayMs).unref();
            },
            checkIntervalMs: 10,
            defaultNextPollMs: 10,
            webhookTtlMs: 60_000,
            getPrincipal: () => 'alice',
            onerror: problem,
            webhookSender: async ({ url, headers, body }) => {
                const response = await receive(new Request(url, { method: 'POST', headers, body }));
                return { status: response.status, body: await response.text() };
            }
        });
        const orders = events.registerEvent('order.updated', {
            emitOnly: true,
            inputSchema: z.object({ orderId: z.string() }),
            payloadSchema: z.object({ orderId: z.string(), status: z.string() }),
            match: (_ctx, event, args) => event.data.orderId === args.orderId,
            transform: (_ctx, event) => ({ data: { ...event.data, status: event.data.status.toUpperCase() } })
        });
        return { events, orders };
    };
    const handler = createMcpHandler(() => new McpServer({ name: 'orders', version: '1.0.0' }, { extensions: [instance().events] }));
    const client = new Client(
        { name: 'host', version: '1.0.0' },
        { versionNegotiation: { mode: { pin: '2026-07-28' } }, extensions: [subscriber] }
    );
    await client.connect(
        new StreamableHTTPClientTransport(new URL('http://localhost/mcp'), { fetch: (url, init) => handler.fetch(new Request(url, init)) })
    );

    await instance().orders.emit({ data: { orderId: '42', status: 'created' } });
    const subscription = await subscriber.subscribe<{ status: string }>({
        name: 'order.updated',
        arguments: { orderId: '42' },
        delivery,
        onGap: problem
    });
    await instance().orders.emit({ data: { orderId: '7', status: 'cancelled' } });
    await instance().orders.emit({ data: { orderId: '42', status: 'paid' } });
    await instance().orders.emit({ data: { orderId: '42', status: 'shipped' } });

    const statuses = new Set<string>();
    for await (const event of subscription) if (statuses.add(event.data.status).size === 2) break;
    expect(statuses).toEqual(new Set(['PAID', 'SHIPPED']));
    expect(problem).not.toHaveBeenCalled();
    await client.close();
    await handler.close();
});
