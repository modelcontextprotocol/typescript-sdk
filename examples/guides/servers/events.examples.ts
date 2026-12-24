/**
 * Companion example for `docs/servers/events.md`.
 *
 * Every `ts` fence on that page is synced from a `//#region` in this file
 * (`pnpm sync:snippets --check`). The file also runs (`pnpm docs:examples`):
 * clients subscribe in process (`handler.fetch`, no port) to what the regions
 * define, and the checks at the end hold the page to its claims.
 *
 *     npx tsx guides/servers/events.examples.ts    # from examples/
 *
 * @module
 */

//#region registerEvent_check
import type { ServerContext } from '@modelcontextprotocol/server';
import { EventsError, EventsExtension } from '@modelcontextprotocol/server/ext/events';
import * as z from 'zod/v4';

// Your upstream: here, a log of ticket changes, each with the time it happened, where a cursor is a position in the log.
const changes: Array<{ changeId: string; at: string; queue: string; ticketId: string; status: string }> = [];

// The user your token verifier authenticated; this one puts the subject in AuthInfo.extra.
function principalOf(ctx: ServerContext): string | null {
    const sub = ctx.http?.authInfo?.extra?.sub;
    return typeof sub === 'string' ? sub : null;
}

// Your access rule: here, a table of what each user may read.
const grants = new Map([['alice', ['queue:billing', 'incidents']]]);
function canRead(principal: string | null, resource: string): boolean {
    return principal !== null && (grants.get(principal) ?? []).includes(resource);
}

const events = new EventsExtension({ getPrincipal: principalOf });

events.registerEvent('ticket.updated', {
    description: 'A ticket in a queue changed status',
    inputSchema: z.object({ queue: z.string() }),
    payloadSchema: z.object({ ticketId: z.string(), status: z.string() }),
    check: async (ctx, { queue }, cursor) => {
        if (!(await canRead(ctx.principal, 'queue:' + queue))) throw new EventsError('forbidden', 'No access');
        if (cursor === null) return { events: [], cursor: String(changes.length) };
        const from = Number(cursor);
        const to = Math.min(changes.length, from + (ctx.maxEvents ?? changes.length));
        const page = changes.slice(from, to).filter(change => change.queue === queue);
        return {
            events: page.map(({ changeId, at, ticketId, status }) => ({ eventId: changeId, timestamp: at, data: { ticketId, status } })),
            cursor: String(to),
            hasMore: to < changes.length
        };
    }
});
//#endregion registerEvent_check

//#region registerEvent_emitOnly
// The open subscriptions, by the id the SDK gives each one.
const open = new Set<string>();

const incidents = events.registerEvent('incident.created', {
    emitOnly: true,
    description: 'A new incident was opened',
    inputSchema: z.object({ severity: z.enum(['P1', 'P2', 'P3']).optional() }),
    payloadSchema: z.object({ incidentId: z.string(), title: z.string(), severity: z.enum(['P1', 'P2', 'P3']) }),
    // match cannot await: keep canRead synchronous, and last, so a promise skips the event instead of counting as true.
    match: (ctx, event, { severity }) =>
        (severity === undefined || event.data.severity === severity) && canRead(ctx.principal, 'incidents'),
    onSubscribe: async ctx => {
        if (!(await canRead(ctx.principal, 'incidents'))) throw new EventsError('forbidden', 'No access');
        open.add(ctx.subscriptionId);
    },
    onUnsubscribe: ctx => {
        open.delete(ctx.subscriptionId);
    }
});

// Wherever your upstream reports an incident, for example in its webhook handler:
await incidents.emit({ eventId: 'INC-7', data: { incidentId: 'INC-7', title: 'Checkout is down', severity: 'P1' } });
//#endregion registerEvent_emitOnly

//#region extensions
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';

const handler = createMcpHandler(() => new McpServer({ name: 'helpdesk', version: '1.0.0' }, { extensions: [events] }));
//#endregion extensions

// ---------------------------------------------------------------------------
// Harness (not shown on the page): clients that talk to a handler in process.
// ---------------------------------------------------------------------------
import type { McpHttpHandler } from '@modelcontextprotocol/server';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { EventsClientOptions, EventSubscription } from '@modelcontextprotocol/client/ext/events';
import { EventsClientExtension, EventsError as ClientEventsError } from '@modelcontextprotocol/client/ext/events';

const claim = (ok: boolean, what: string): void => {
    if (!ok) throw new Error(`servers/events.md: ${what}`);
};

// A 2026-07-28 client whose requests `target` serves in process, authenticated as `user`.
async function connect(
    target: McpHttpHandler,
    options: EventsClientOptions = {},
    user = 'alice'
): Promise<{ client: Client; subscriber: EventsClientExtension }> {
    const subscriber = new EventsClientExtension(options);
    const client = new Client(
        { name: 'events-docs-check', version: '1.0.0' },
        { versionNegotiation: { mode: 'auto' }, extensions: [subscriber] }
    );
    const authInfo = { token: user, clientId: 'events-docs-check', scopes: [], extra: { sub: user } };
    await client.connect(
        new StreamableHTTPClientTransport(new URL('http://localhost/mcp'), {
            fetch: (url, init) => target.fetch(new Request(url, init), { authInfo })
        })
    );
    return { client, subscriber };
}

// The next `count` events of `subscription`, then it is cancelled.
async function take<T>(subscription: EventSubscription<T>, count: number): Promise<T[]> {
    const data: T[] = [];
    for await (const event of subscription) {
        data.push(event.data);
        if (data.length === count) break;
    }
    return data;
}

// The check type, by push and by poll: both replay the billing changes since cursor '0'.
const happened = new Date().toISOString();
changes.push(
    { changeId: 'c1', at: happened, queue: 'billing', ticketId: 'T-7', status: 'open' },
    { changeId: 'c2', at: happened, queue: 'shipping', ticketId: 'T-8', status: 'open' },
    { changeId: 'c3', at: happened, queue: 'billing', ticketId: 'T-7', status: 'closed' }
);
const BILLING = JSON.stringify([
    { ticketId: 'T-7', status: 'open' },
    { ticketId: 'T-7', status: 'closed' }
]);
const helpdesk = await connect(handler);
const listed = await helpdesk.subscriber.list();
claim(
    JSON.stringify(listed.events.map(type => [type.name, type.delivery])) ===
        JSON.stringify([
            ['ticket.updated', ['poll', 'push']],
            ['incident.created', ['poll', 'push']]
        ]),
    'without webhook options, both types offer poll and push'
);
for (const delivery of ['push', 'poll'] as const) {
    const tickets = await helpdesk.subscriber.subscribe({ name: 'ticket.updated', arguments: { queue: 'billing' }, cursor: '0', delivery });
    claim(JSON.stringify(await take(tickets, 2)) === BILLING, `${delivery}: check must deliver the billing changes since the cursor`);
}

// Push still streams when the handler answers everything else as plain JSON.
const jsonOnly = createMcpHandler(() => new McpServer({ name: 'helpdesk', version: '1.0.0' }, { extensions: [events] }), {
    responseMode: 'json'
});
const plain = await connect(jsonOnly);
const streamed = await plain.subscriber.subscribe({ name: 'ticket.updated', arguments: { queue: 'billing' }, cursor: '0' });
claim(streamed.deliveryMode === 'push', "push is chosen under responseMode: 'json'");
claim(JSON.stringify(await take(streamed, 2)) === BILLING, "push must stream under responseMode: 'json'");

// The emit-only type: match drops the P2, the hooks track the subscription.
const p1 = await helpdesk.subscriber.subscribe({ name: 'incident.created', arguments: { severity: 'P1' } });
claim(open.size === 1, 'onSubscribe must run when the subscription starts');
await incidents.emit({ eventId: 'INC-8', data: { incidentId: 'INC-8', title: 'Search is slow', severity: 'P2' } });
await incidents.emit({ eventId: 'INC-9', data: { incidentId: 'INC-9', title: 'Login fails', severity: 'P1' } });
claim(
    JSON.stringify(await take(p1, 1)) === JSON.stringify([{ incidentId: 'INC-9', title: 'Login fails', severity: 'P1' }]),
    'match must keep the P2 incident from a P1 subscription'
);
claim(open.size === 0, 'onUnsubscribe must run when the subscription ends');

// Another user who passes alice's arguments is refused.
grants.set('bob', ['queue:shipping']);
const bob = await connect(handler, {}, 'bob');
for (const delivery of ['push', 'poll'] as const) {
    for (const type of [
        { name: 'ticket.updated', arguments: { queue: 'billing' } },
        { name: 'incident.created', arguments: { severity: 'P1' } }
    ]) {
        const outcome = await bob.subscriber.subscribe({ ...type, cursor: '0', delivery }).catch((error: unknown) => error);
        claim(
            outcome instanceof ClientEventsError && outcome.kind === 'forbidden',
            `${delivery}: ${type.name} must refuse a user without access`
        );
    }
}

// A live push stream gets nothing emitted while its user has no access.
grants.set('bob', ['incidents']);
const sameName = await bob.subscriber
    .subscribe({ name: 'ticket.updated', arguments: { queue: 'incidents' } })
    .catch((error: unknown) => error);
claim(sameName instanceof ClientEventsError && sameName.kind === 'forbidden', 'the incident grant must not open a queue of that name');
const watching = await bob.subscriber.subscribe({ name: 'incident.created', arguments: {}, delivery: 'push' });
grants.delete('bob');
await incidents.emit({ data: { incidentId: 'hidden', title: 'Hidden', severity: 'P3' } });
await new Promise(resolve => setTimeout(resolve, 50));
grants.set('bob', ['incidents']);
await incidents.emit({ data: { incidentId: 'shown', title: 'Shown', severity: 'P3' } });
claim(JSON.stringify(await take(watching, 1)).includes('shown'), 'push: match must keep an incident from a user who lost access');
await bob.client.close();

// Terminate one subscription; its client's loop ends with the error.
const revoked = await helpdesk.subscriber.subscribe({ name: 'incident.created', arguments: {} });
const [revokedId] = open;

//#region terminate
// Ends one subscription, by the id its hooks received as ctx.subscriptionId.
function revoke(subscriptionId: string): Promise<void> {
    return incidents.terminate(new EventsError('forbidden', 'Access revoked'), { subscriptionId });
}
//#endregion terminate

await revoke(revokedId!);
let ended: unknown;
try {
    await take(revoked, 1);
} catch (error) {
    ended = error;
}
claim(ended instanceof ClientEventsError && ended.kind === 'forbidden', "terminate must end the client's loop with its error");
claim(open.size === 0, 'terminate must run onUnsubscribe');

//#region webhook_setup
import { nodeWebhookSender } from '@modelcontextprotocol/server/ext/events/node';

const webhookEvents = new EventsExtension({
    webhookTtlMs: 30 * 60_000,
    webhookSender: nodeWebhookSender(),
    getPrincipal: principalOf
});
//#endregion webhook_setup

let partial: unknown;
try {
    new EventsExtension({ webhookTtlMs: 30 * 60_000, webhookSender: nodeWebhookSender() });
} catch (error) {
    partial = error;
}
claim(partial instanceof TypeError, 'webhook options without getPrincipal must throw TypeError');

// A stand-in for a shared database: string values, each deleted at its expiry.
const database = new Map<string, { value: string; expiresAt: number }>();
const kv = {
    get: async (key: string) => {
        const entry = database.get(key);
        return entry !== undefined && entry.expiresAt > Date.now() ? entry.value : undefined;
    },
    set: async (key: string, value: string, expiresAt: number) => {
        database.set(key, { value, expiresAt });
    },
    delete: async (key: string) => database.delete(key),
    keys: async function* (prefix: string) {
        for (const key of database.keys()) if (key.startsWith(prefix)) yield key;
    }
};

//#region webhook_store
import type { WebhookSubscriptionRecord, WebhookSubscriptionStore } from '@modelcontextprotocol/server/ext/events';

// What the store needs from a database every replica shares, such as Redis.
interface SharedKeyValue {
    get(key: string): Promise<string | undefined>;
    // The database deletes the key at expiresAt (with Redis: SET ... PXAT expiresAt).
    set(key: string, value: string, expiresAt: number): Promise<void>;
    delete(key: string): Promise<boolean>;
    keys(prefix: string): AsyncIterable<string>;
}

function sharedWebhookStore(kv: SharedKeyValue): WebhookSubscriptionStore {
    const read = async (id: string) => {
        const json = await kv.get(`events:sub:${id}`);
        return json === undefined ? undefined : (JSON.parse(json) as WebhookSubscriptionRecord);
    };
    return {
        get: read,
        async put(record) {
            // A minute past expiresAt, so the SDK's expiry timer still reads the record and runs onUnsubscribe.
            const keepUntil = record.expiresAt + 60_000;
            await kv.set(`events:sub:${record.id}`, JSON.stringify(record), keepUntil);
            await kv.set(`events:name:${record.name}:${record.id}`, '', keepUntil);
        },
        async delete(id) {
            const record = await read(id);
            if (record !== undefined) await kv.delete(`events:name:${record.name}:${id}`);
            return kv.delete(`events:sub:${id}`);
        },
        async *listByName(name) {
            const prefix = `events:name:${name}:`;
            for await (const key of kv.keys(prefix)) {
                const record = await read(key.slice(prefix.length));
                if (record !== undefined) yield record;
            }
        }
    };
}

// `kv` is your SharedKeyValue client for that database, connected at startup.
const replicated = new EventsExtension({
    webhookTtlMs: 30 * 60_000,
    webhookSender: nodeWebhookSender(),
    webhookStore: sharedWebhookStore(kv),
    getPrincipal: principalOf
});
//#endregion webhook_store

// Two replicas share the store; their webhook POSTs reach the client's receiver in process.
let receive: (request: Request) => Promise<Response> = async () => new Response(null, { status: 503 });
function replica() {
    const extension = new EventsExtension({
        webhookTtlMs: 60_000,
        webhookSender: async ({ url, headers, body }) => {
            const response = await receive(new Request(url, { method: 'POST', headers, body }));
            return { status: response.status, body: await response.text() };
        },
        webhookStore: sharedWebhookStore(kv),
        getPrincipal: () => 'ops'
    });
    const feed = extension.registerEvent('incident.created', {
        emitOnly: true,
        payloadSchema: z.object({ incidentId: z.string(), title: z.string(), severity: z.enum(['P1', 'P2', 'P3']) })
    });
    return { extension, feed };
}
const [first, second] = [replica(), replica()];
const handlerOf = (extension: EventsExtension) =>
    createMcpHandler(() => new McpServer({ name: 'helpdesk', version: '1.0.0' }, { extensions: [extension] }));
const firstHandler = handlerOf(first.extension);
const hooked = await connect(firstHandler, { webhook: { url: 'https://hooks.example.com/mcp/events' } });
receive = hooked.subscriber.createWebhookHandler();
const hook = await hooked.subscriber.subscribe({ name: 'incident.created', arguments: {} });
claim(hook.deliveryMode === 'webhook', 'a client with a webhook URL must subscribe by webhook');
const stored = [...database.keys()].filter(key => key.startsWith('events:sub:'));
claim(stored.length === 1, 'the subscription must be stored in the shared store');
const record = JSON.parse(database.get(stored[0]!)!.value) as WebhookSubscriptionRecord;
claim(record.secret.startsWith('whsec_'), 'the stored record must hold the webhook secret');
// An emit on the other replica reaches the subscription made through the first.
await second.feed.emit({ eventId: 'INC-10', data: { incidentId: 'INC-10', title: 'Payments are down', severity: 'P1' } });
claim(
    JSON.stringify(await take(hook, 1)) === JSON.stringify([{ incidentId: 'INC-10', title: 'Payments are down', severity: 'P1' }]),
    'emit() on one replica must reach a webhook subscription made on another'
);
claim(database.size === 0, 'cancel must delete the record from the shared store');

// A stand-in for a queue that delivers each message after its delay.
const queued: WebhookRedelivery[] = [];
const queue: DelayQueue = {
    send: async redelivery => {
        queued.push(redelivery);
    }
};

//#region serverless
import type { WebhookRedelivery } from '@modelcontextprotocol/server/ext/events';

// What the functions below use of the host: the context AWS Lambda passes each invocation, and a queue that delivers a message after a delay.
interface InvocationContext {
    getRemainingTimeInMillis(): number;
}
interface DelayQueue {
    send(redelivery: WebhookRedelivery, delayMs: number): Promise<void>;
}

// `queue` is your DelayQueue client, such as one for Amazon SQS.
const serverless = new EventsExtension({
    webhookTtlMs: 30 * 60_000,
    webhookSender: nodeWebhookSender(),
    webhookStore: sharedWebhookStore(kv),
    getPrincipal: principalOf,
    // Short enough for one invocation, where a `terminated` body waits them out; events without a cursor wait them out in the queue.
    webhookRetryDelaysMs: [1000, 3000],
    // Each failed POST of an event without a cursor, with a wait left, goes to the queue to be redelivered after that wait.
    webhookRetryQueue: redelivery => queue.send(redelivery, redelivery.delayMs)
});

const quakes = serverless.registerEvent('quake.detected', {
    emitOnly: true,
    description: 'An earthquake was detected',
    // No cursors: failed POSTs can go to the queue, and a new instance reports no gap.
    replay: false,
    payloadSchema: z.object({ region: z.string(), magnitude: z.number() })
});

// The function that reports a quake: it emits, then waits for the webhook POSTs before it returns.
async function reportQuake(quake: { region: string; magnitude: number }, context: InvocationContext): Promise<void> {
    await quakes.emit({ data: quake });
    // Stop waiting 5 seconds before the invocation's time limit, when settled() rejects with a TimeoutError.
    const signal = AbortSignal.timeout(Math.max(0, context.getRemainingTimeInMillis() - 5000));
    await serverless.settled({ signal }).catch(() => {});
}

// The function the queue invokes with each redelivery once its delay has passed.
async function redeliverWebhook(redelivery: WebhookRedelivery): Promise<void> {
    await serverless.redeliver(redelivery);
}
//#endregion serverless

// With no webhook subscription to the type, settled() resolves; a redelivery whose subscription is gone is dropped.
await reportQuake({ region: 'Kanto', magnitude: 6.1 }, { getRemainingTimeInMillis: () => 30_000 });
await redeliverWebhook({
    subscriptionId: 'gone',
    createdAt: 0,
    webhookId: 'msg_gone',
    body: '{"eventId":"evt_gone"}',
    attempts: 1,
    delayMs: 1000
});
claim(queued.length === 0, 'nothing failed, so nothing may reach the queue');

//#region storage
import { InMemoryEventsStorage } from '@modelcontextprotocol/server/ext/events';

const durable = new EventsExtension({
    // In production, your own EventsStorage on a database every instance shares.
    storage: new InMemoryEventsStorage(),
    webhookTtlMs: 30 * 60_000,
    webhookSender: nodeWebhookSender(),
    getPrincipal: principalOf
});

const orders = durable.registerEvent('order.paid', {
    emitOnly: true,
    payloadSchema: z.object({ orderId: z.string(), customer: z.string() }),
    match: (ctx, event) => event.data.customer === ctx.principal
});

await orders.emit({ eventId: 'order-42', data: { orderId: '42', customer: 'alice' } });
//#endregion storage

type ExecutionContext = { waitUntil(work: Promise<unknown>): void };

//#region storage_flush
async function onOrderPaid(data: { orderId: string; customer: string }, ctx: ExecutionContext) {
    await orders.emit({ data });
    ctx.waitUntil(durable.flush());
}

// From cron, to retry failed sends.
const onCron = () => durable.flush();
//#endregion storage_flush

const background: Promise<unknown>[] = [];
await onOrderPaid({ orderId: '43', customer: 'alice' }, { waitUntil: work => void background.push(work) });
await Promise.all([...background, onCron()]);

for (const extension of [webhookEvents, replicated, serverless])
    new McpServer({ name: 'docs-check', version: '1.0.0' }, { extensions: [extension] });
for (const { client } of [helpdesk, plain, hooked]) await client.close();
for (const target of [handler, jsonOnly, firstHandler]) await target.close();
