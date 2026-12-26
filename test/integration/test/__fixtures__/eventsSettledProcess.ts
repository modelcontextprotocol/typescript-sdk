/**
 * A script of `test/events/eventsProcessLifecycle.test.ts` that holds the
 * webhook subscription in `RECORD` in its own store, emits one `plain` event
 * to it, awaits `settled()` and prints `settled`. It has no IPC channel, so
 * nothing but the SDK keeps it running.
 */
import type { WebhookSubscriptionRecord } from '@modelcontextprotocol/server/ext/events';
import { EventsExtension, InMemoryWebhookSubscriptionStore } from '@modelcontextprotocol/server/ext/events';
import { nodeWebhookSender } from '@modelcontextprotocol/server/ext/events/node';

import { registerEventTypes } from './eventsInstanceProcess';

const record = JSON.parse(process.env.RECORD!) as WebhookSubscriptionRecord;
const webhookStore = new InMemoryWebhookSubscriptionStore();
await webhookStore.put(record);
const events = new EventsExtension({
    webhookTtlMs: 60_000,
    webhookSender: nodeWebhookSender(),
    trustedOrigins: [new URL(record.url).origin],
    getPrincipal: () => 'tenant',
    webhookRetryDelaysMs: [500],
    webhookStore
});
await registerEventTypes(events).plain.emit({ data: { n: 1 } });
await events.settled();
console.log('settled');
