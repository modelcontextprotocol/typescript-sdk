import { createHash } from 'node:crypto';

import { CLIENT_INFO_META_KEY } from '@modelcontextprotocol/core-internal';
import { generateWebhookSecret, parseWebhookSecret, verifyWebhookSignature } from '@modelcontextprotocol/core-internal/ext/events';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as z from 'zod/v4';

import type {
    CheckContext,
    EventContext,
    EventResult,
    EventsOptions,
    ListEventsResult,
    PollEventsResult,
    SubscribeEventsResult,
    WebhookRedelivery,
    WebhookSendOutcome,
    WebhookSendRequest,
    WebhookSubscriptionRecord,
    WebhookSubscriptionStore
} from '../../../src/ext/events/index';
import { EventsError, EventsExtension, InMemoryWebhookSubscriptionStore } from '../../../src/ext/events/index';
import type { EventsTestHook } from '../../../src/ext/events/testHook';
import { errorOf, readFrames, resultOf, serve } from './harness';

const P = z.object({ n: z.number() });
const HOOK = 'https://hooks.example.com/mcp';
const OTHER_HOOK = 'https://other.example.com/hook';
const SECRET = generateWebhookSecret();
const SUB_ID = /^sub_[\w-]{22}$/;
const UNSUPPORTED = { code: -32_026, data: { feature: 'deliveryMode', value: 'webhook' } };

type Respond = (request: WebhookSendRequest) => WebhookSendOutcome | Promise<WebhookSendOutcome>;
type Check = (ctx: CheckContext, args: Record<string, unknown>, cursor: string | null) => EventResult<{ n: number }>;

interface SubscribeInput {
    name?: string;
    arguments?: Record<string, unknown>;
    url?: string;
    secret?: string;
    cursor?: string | null;
    ttlMs?: number | null;
    maxAgeMs?: number;
}

const getPrincipal: EventsOptions['getPrincipal'] = ctx => (ctx.http?.authInfo?.extra?.sub as string | undefined) ?? null;

function testHook(events: EventsExtension): EventsTestHook {
    return (events as unknown as Record<symbol, EventsTestHook>)[Symbol.for('mcp.events.testHook')]!;
}

function bodyOf(request: WebhookSendRequest): Record<string, unknown> {
    return JSON.parse(request.body) as Record<string, unknown>;
}

function isVerification(request: WebhookSendRequest): boolean {
    return bodyOf(request).type === 'verification';
}

// Echoes a verification challenge, and answers anything else with `answer()`.
function echo(answer: () => WebhookSendOutcome = () => ({ status: 200, body: '' })): Respond {
    return request => {
        const body = bodyOf(request);
        return body.type === 'verification' ? { status: 200, body: JSON.stringify({ challenge: body.challenge }) } : answer();
    };
}

// A sender that records each request and answers with `respond`; signing runs off the fake clock, so tests wait with `until`.
function receiver(respond: Respond) {
    const requests: WebhookSendRequest[] = [];
    const waiters: Array<{ count: number; resolve(): void }> = [];
    const sender = (request: WebhookSendRequest): Promise<WebhookSendOutcome> => {
        requests.push(request);
        for (const waiter of waiters) if (requests.length >= waiter.count) waiter.resolve();
        return Promise.resolve(respond(request));
    };
    const until = (count: number): Promise<void> =>
        new Promise(resolve => {
            if (requests.length >= count) resolve();
            else waiters.push({ count, resolve });
        });
    return { sender, requests, until, deliveries: () => requests.filter(request => !isVerification(request)) };
}

const extensions: EventsExtension[] = [];

// One server process in webhook mode, with its own recording sender.
function replica(options: Partial<EventsOptions> & { respond?: Respond } = {}) {
    const { respond = echo(), ...rest } = options;
    const post = receiver(respond);
    const events = new EventsExtension({ webhookTtlMs: 1_800_000, webhookSender: post.sender, getPrincipal, ...rest });
    extensions.push(events);
    return { events, post, hook: testHook(events) };
}

// Requests as one principal; `null` sends no auth info.
function client(events: EventsExtension, principal: string | null = 'u1') {
    const authInfo = { token: 'tok', clientId: 'app', scopes: [], extra: { sub: principal } };
    const { rpc } = serve(events, principal === null ? {} : { authInfo });
    return {
        rpc,
        subscribe: ({ name = 'e', url = HOOK, secret = SECRET, ...rest }: SubscribeInput = {}) =>
            rpc('events/subscribe', { name, delivery: { mode: 'webhook', url, secret }, ...rest }),
        unsubscribe: ({ name = 'e', url = HOOK, ...rest }: { name?: string; arguments?: Record<string, unknown>; url?: string } = {}) =>
            rpc('events/unsubscribe', { name, delivery: { url }, ...rest })
    };
}

// The expected id, computed apart from the SDK: `key` is written with its object keys already sorted.
function idOf(key: unknown[]): string {
    return `sub_${createHash('sha256').update(JSON.stringify(key)).digest('base64url').slice(0, 22)}`;
}

function subscribed(reply: Parameters<typeof resultOf>[0]): SubscribeEventsResult {
    return resultOf(reply) as SubscribeEventsResult;
}

async function stored(store: InMemoryWebhookSubscriptionStore, name = 'e'): Promise<WebhookSubscriptionRecord[]> {
    const records: WebhookSubscriptionRecord[] = [];
    for await (const record of store.listByName(name)) records.push(record);
    return records;
}

function verifies(request: WebhookSendRequest, secret: string): Promise<boolean> {
    const { headers } = request;
    return verifyWebhookSignature(
        [parseWebhookSecret(secret)!],
        headers['webhook-id']!,
        Number(headers['webhook-timestamp']),
        request.body,
        headers['webhook-signature']!
    );
}

// Lets queued work act on answers already received, without moving the clock.
const settle = (): Promise<unknown> => vi.advanceTimersByTimeAsync(0);

// Drops every timer without firing it, as Cloudflare Workers do once the request that set them ends; vi.clearAllTimers() also sets the clock back to its start, so the time is kept.
function dropTimers(): void {
    const now = Date.now();
    vi.clearAllTimers();
    vi.setSystemTime(now);
}

const REVOKED = { code: -32_024, message: 'Forbidden', data: { reason: 'Access revoked' } };

function revoked(): EventsError {
    return new EventsError('forbidden', 'Forbidden', { reason: 'Access revoked' });
}

type Gated = 'get' | 'put' | 'listByName';

// A store whose next `get`, `put` or `listByName` waits for the test, which can act while a subscribe or a fan-out is between its steps.
class GatedStore extends InMemoryWebhookSubscriptionStore {
    #held: { method: Gated; reached(): void; released: Promise<void> } | undefined;

    hold(method: Gated): { reached: Promise<void>; release(): void } {
        let reached!: () => void;
        let release!: () => void;
        const arrived = new Promise<void>(resolve => (reached = resolve));
        this.#held = { method, reached, released: new Promise<void>(resolve => (release = resolve)) };
        return { reached: arrived, release };
    }

    override async get(id: string): Promise<WebhookSubscriptionRecord | undefined> {
        await this.#wait('get');
        return super.get(id);
    }

    override async put(record: WebhookSubscriptionRecord): Promise<void> {
        await this.#wait('put');
        return super.put(record);
    }

    override async *listByName(name: string): AsyncIterable<WebhookSubscriptionRecord> {
        await this.#wait('listByName');
        yield* super.listByName(name);
    }

    async #wait(method: Gated): Promise<void> {
        const held = this.#held;
        if (held?.method !== method) return;
        this.#held = undefined;
        held.reached();
        await held.released;
    }
}

// A store whose listByName throws after yielding `after` records on the next calls fail() asks for; `listings` counts the calls.
class FlakyStore extends InMemoryWebhookSubscriptionStore {
    listings = 0;
    #failing = 0;
    #after = 0;

    fail(listings: number, after: number): void {
        this.#failing = listings;
        this.#after = after;
    }

    override async *listByName(name: string): AsyncIterable<WebhookSubscriptionRecord> {
        this.listings += 1;
        const failing = this.#failing > 0;
        if (failing) this.#failing -= 1;
        let yielded = 0;
        for await (const record of super.listByName(name)) {
            if (failing && yielded === this.#after) throw new Error('store unavailable');
            yield record;
            yielded += 1;
        }
        if (failing) throw new Error('store unavailable');
    }
}

// A store whose next `get` or `delete` rejects once, as a remote store's call can.
class FailingStore extends InMemoryWebhookSubscriptionStore {
    #failing: 'get' | 'delete' | undefined;

    failNext(method: 'get' | 'delete'): void {
        this.#failing = method;
    }

    override get(id: string): Promise<WebhookSubscriptionRecord | undefined> {
        return this.#fails('get') ?? super.get(id);
    }

    override delete(id: string): Promise<boolean> {
        return this.#fails('delete') ?? super.delete(id);
    }

    #fails(method: 'get' | 'delete'): Promise<never> | undefined {
        if (this.#failing !== method) return undefined;
        this.#failing = undefined;
        return Promise.reject(new Error(`store ${method} failed`));
    }
}

// A store whose next put waits for `write()` before it writes (or `fail()`, when it rejects without writing) and for `answer()` before it resolves, and whose next get can be made to fail.
class SteppedStore extends InMemoryWebhookSubscriptionStore {
    #put: { reached(): void; write: Promise<void>; answer: Promise<void> } | undefined;
    #failGet = false;

    holdPut(): { reached: Promise<void>; write(): void; fail(): void; answer(): void } {
        let reached!: () => void;
        let write!: () => void;
        let fail!: () => void;
        let answer!: () => void;
        const arrived = new Promise<void>(resolve => (reached = resolve));
        this.#put = {
            reached,
            write: new Promise<void>((resolve, reject) => {
                write = resolve;
                fail = () => reject(new Error('store put failed'));
            }),
            answer: new Promise<void>(resolve => (answer = resolve))
        };
        return { reached: arrived, write, fail, answer };
    }

    failNextGet(): void {
        this.#failGet = true;
    }

    override async get(id: string): Promise<WebhookSubscriptionRecord | undefined> {
        if (this.#failGet) {
            this.#failGet = false;
            throw new Error('store get failed');
        }
        return super.get(id);
    }

    override async put(record: WebhookSubscriptionRecord): Promise<void> {
        const held = this.#put;
        this.#put = undefined;
        if (held === undefined) return super.put(record);
        held.reached();
        await held.write;
        await super.put(record);
        await held.answer;
    }
}

// A store whose listings wait `pace` ms before each record they yield, as a slow remote store does.
class SlowStore extends InMemoryWebhookSubscriptionStore {
    pace = 0;

    override async *listByName(name: string): AsyncIterable<WebhookSubscriptionRecord> {
        for await (const record of super.listByName(name)) {
            if (this.pace > 0) await new Promise(resolve => setTimeout(resolve, this.pace));
            yield record;
        }
    }
}

// A store that keeps each record as JSON, as a store on a shared database does.
class JsonStore implements WebhookSubscriptionStore {
    readonly #records = new Map<string, string>();

    get(id: string): Promise<WebhookSubscriptionRecord | undefined> {
        const json = this.#records.get(id);
        return Promise.resolve(json === undefined ? undefined : (JSON.parse(json) as WebhookSubscriptionRecord));
    }

    put(record: WebhookSubscriptionRecord): Promise<void> {
        this.#records.set(record.id, JSON.stringify(record));
        return Promise.resolve();
    }

    delete(id: string): Promise<boolean> {
        return Promise.resolve(this.#records.delete(id));
    }

    async *listByName(name: string): AsyncIterable<WebhookSubscriptionRecord> {
        for (const json of this.#records.values()) {
            const record = JSON.parse(json) as WebhookSubscriptionRecord;
            if (record.name === name) yield record;
        }
    }
}

beforeEach(() => {
    vi.useFakeTimers();
});

afterEach(() => {
    for (const events of extensions.splice(0)) testHook(events).restart();
    vi.useRealTimers();
});

describe('events/subscribe: validation', () => {
    it('needs webhook mode and a principal, checked before the event type', async () => {
        const plain = new EventsExtension({ getPrincipal });
        plain.registerEvent('e', { emitOnly: true, payloadSchema: P });
        const off = client(plain);
        const list = resultOf(await off.rpc('events/list')) as ListEventsResult;
        expect(list.events[0]!.delivery).toEqual(['poll', 'push']);
        expect(errorOf(await off.subscribe())).toMatchObject(UNSUPPORTED);
        expect(errorOf(await off.subscribe({ name: 'missing' }))).toMatchObject(UNSUPPORTED);
        expect(errorOf(await off.unsubscribe())).toMatchObject(UNSUPPORTED);
        const legacy = { name: 'e', delivery: { mode: 'webhook', url: HOOK, secret: SECRET } };
        expect(errorOf(await off.rpc('events/subscribe', legacy, { era: 'legacy' }))).toMatchObject({ code: -32_601 });

        const { events, post } = replica();
        events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        events.registerEvent('no-hook', { emitOnly: true, payloadSchema: P, delivery: { webhook: false } });
        const anonymous = client(events, null);
        expect(errorOf(await anonymous.subscribe())).toMatchObject({ code: -32_024 });
        expect(errorOf(await anonymous.subscribe({ name: 'missing' }))).toMatchObject({ code: -32_024 });
        expect(errorOf(await anonymous.unsubscribe())).toMatchObject({ code: -32_024 });
        const alice = client(events);
        expect(errorOf(await alice.subscribe({ name: 'missing' }))).toMatchObject({ code: -32_023, data: { kind: 'event' } });
        expect(errorOf(await alice.subscribe({ name: 'no-hook', url: 'http://example.com/hook' }))).toMatchObject(UNSUPPORTED);
        expect(errorOf(await alice.rpc('events/subscribe', legacy, { era: 'legacy' }))).toMatchObject({ code: -32_601 });
        expect(post.requests).toHaveLength(0);
    });

    it('requires https unless the exact origin is trusted', async () => {
        const { events, post } = replica({ trustedOrigins: ['http://127.0.0.1:9000'] });
        events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        const alice = client(events);
        for (const url of [
            'http://example.com/hook',
            'hooks.example.com/mcp',
            'http://127.0.0.1:9001/hook',
            'http://localhost:9000/hook'
        ]) {
            expect(errorOf(await alice.subscribe({ url }))).toMatchObject({ code: -32_602 });
        }
        expect(post.requests).toHaveLength(0);
        subscribed(await alice.subscribe({ url: 'http://127.0.0.1:9000/hook' }));
        subscribed(await alice.subscribe({ url: HOOK }));
        expect(post.requests.map(request => [request.url, request.trusted])).toEqual([
            ['http://127.0.0.1:9000/hook', true],
            [HOOK, false]
        ]);
    });

    it('lists webhook only to a caller with a principal, and leaves out for the others a type that offers nothing else', async () => {
        const getPrincipalCalls = vi.fn(getPrincipal);
        const { events } = replica({ getPrincipal: getPrincipalCalls });
        events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        events.registerEvent('hook-only', { emitOnly: true, payloadSchema: P, delivery: { poll: false, push: false } });
        const listed = async (principal: string | null) => {
            const list = resultOf(await client(events, principal).rpc('events/list')) as ListEventsResult;
            return list.events.map(descriptor => [descriptor.name, descriptor.delivery]);
        };
        expect(await listed('u1')).toEqual([
            ['e', ['poll', 'push', 'webhook']],
            ['hook-only', ['webhook']]
        ]);
        expect(await listed(null)).toEqual([['e', ['poll', 'push']]]);
        expect(getPrincipalCalls).toHaveBeenCalledTimes(2);
    });

    it('refuses a delivery.url longer than 2 048 characters before any POST', async () => {
        const { events, post } = replica();
        events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        const alice = client(events);
        const prefix = `${HOOK}?pad=`;
        const long = prefix + 'x'.repeat(2049 - prefix.length);
        expect(long).toHaveLength(2049);
        expect(errorOf(await alice.subscribe({ url: long }))).toMatchObject({
            code: -32_602,
            message: 'delivery.url must be at most 2048 characters'
        });
        expect(post.requests).toHaveLength(0);
        subscribed(await alice.subscribe({ url: long.slice(0, 2048) }));
        expect(post.requests.map(request => request.url)).toEqual([long.slice(0, 2048)]);
    });

    it('refuses arguments over 65 536 characters of canonical JSON in every mode, before any lease, stream, POST or record', async () => {
        const onSubscribe = vi.fn();
        const store = new InMemoryWebhookSubscriptionStore();
        const { events, post, hook } = replica({ webhookStore: store });
        events.registerEvent('e', { emitOnly: true, payloadSchema: P, onSubscribe });
        const alice = client(events);
        // `{"pad":"…"}` is 10 characters around the padding; an inputSchema that strips `pad` would accept it.
        const padded = (length: number) => ({ pad: 'x'.repeat(length - 10) });
        const tooLong = { code: -32_602, message: 'arguments must be at most 65536 characters as canonical JSON' };
        const args = padded(65_537);
        expect(errorOf(await alice.rpc('events/poll', { name: 'e', arguments: args }))).toMatchObject(tooLong);
        expect(errorOf(await alice.rpc('events/stream', { name: 'e', arguments: args }))).toMatchObject(tooLong);
        expect(errorOf(await alice.subscribe({ arguments: args }))).toMatchObject(tooLong);
        expect(errorOf(await alice.unsubscribe({ arguments: args }))).toMatchObject(tooLong);
        expect(hook.state()).toMatchObject({ pollLeases: 0, pushStreams: 0, webhookSubscriptions: 0, webhookExpiryTimers: 0 });
        expect(post.requests).toHaveLength(0);
        expect(await stored(store)).toEqual([]);
        expect(onSubscribe).not.toHaveBeenCalled();

        resultOf(await alice.rpc('events/poll', { name: 'e', arguments: padded(65_536) }));
        expect(hook.state().pollLeases).toBe(1);
    });

    const PAD = 'x'.repeat(131_073);

    it.each([
        ['its params', {}, { cursor: PAD }],
        ['a string id', { id: PAD }, {}],
        ['the clientInfo name of its _meta envelope', {}, { _meta: { [CLIENT_INFO_META_KEY]: { name: PAD, version: '1.0.0' } } }],
        ['inputResponses', {}, { inputResponses: { r1: { pad: PAD } } }],
        ['requestState', {}, { requestState: PAD }],
        // Keys the params parse drops, which the request the protocol layer keeps still holds.
        ['an unknown key of its related-task _meta', {}, { _meta: { 'io.modelcontextprotocol/related-task': { taskId: 't', pad: PAD } } }],
        ['an own "__proto__" key in its params', {}, JSON.parse(`{"__proto__":"${PAD}"}`) as object],
        ['an own "__proto__" key in its _meta', {}, { _meta: JSON.parse(`{"__proto__":{"p":"${PAD}"}}`) as object }]
    ])(
        'refuses a request over 131 072 characters of canonical JSON by %s in every mode, before any lease, stream, POST or record',
        async (_, init, padding) => {
            const onSubscribe = vi.fn();
            const store = new InMemoryWebhookSubscriptionStore();
            const { events, post, hook } = replica({ webhookStore: store });
            events.registerEvent('e', { emitOnly: true, payloadSchema: P, onSubscribe });
            const alice = client(events);
            const tooLong = { code: -32_602, message: 'request must be at most 131072 characters as canonical JSON' };
            const requests: Array<[string, object]> = [
                ['events/poll', { name: 'e' }],
                ['events/subscribe', { name: 'e', delivery: { mode: 'webhook', url: HOOK, secret: SECRET } }],
                ['events/unsubscribe', { name: 'e', delivery: { url: HOOK } }],
                ['events/stream', { name: 'e' }]
            ];
            for (const [method, params] of requests)
                expect(errorOf(await alice.rpc(method, { ...params, ...padding }, init))).toMatchObject(tooLong);
            expect(hook.state()).toMatchObject({ pollLeases: 0, pushStreams: 0, webhookSubscriptions: 0, webhookExpiryTimers: 0 });
            expect(post.requests).toHaveLength(0);
            expect(await stored(store)).toEqual([]);
            expect(onSubscribe).not.toHaveBeenCalled();

            resultOf(await alice.rpc('events/poll', { name: 'e', cursor: null }, { id: 'x'.repeat(64) }));
            subscribed(await alice.subscribe({ cursor: null }));
            expect(hook.state()).toMatchObject({ pollLeases: 1, webhookExpiryTimers: 1 });
        }
    );

    it('validates the secret', async () => {
        const { events, post } = replica();
        events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        const alice = client(events);
        const secrets = ['whsec_short', `whsec_${btoa('x'.repeat(23))}`, `whsec_${btoa('x'.repeat(65))}`, btoa('x'.repeat(32))];
        for (const secret of secrets) expect(errorOf(await alice.subscribe({ secret }))).toMatchObject({ code: -32_602 });
        expect(post.requests).toHaveLength(0);
    });

    it('derives one stable id per (principal, url, name, arguments)', async () => {
        const onSubscribe = vi.fn();
        const { events, post } = replica();
        events.registerEvent('e', { emitOnly: true, payloadSchema: P, onSubscribe });
        events.registerEvent('f', { emitOnly: true, payloadSchema: P });
        const alice = client(events);
        const first = subscribed(await alice.subscribe({ arguments: { a: 1, b: { c: 2 } } }));
        const reordered = subscribed(await alice.subscribe({ arguments: { b: { c: 2 }, a: 1 } }));
        expect(first.id).toBe(idOf(['u1', HOOK, 'e', { a: 1, b: { c: 2 } }]));
        expect(first.id).toMatch(SUB_ID);
        expect(reordered.id).toBe(first.id);
        expect(onSubscribe).toHaveBeenCalledOnce();
        expect(onSubscribe.mock.calls[0]![0]).toMatchObject({ name: 'e', subscriptionId: first.id, principal: 'u1', mode: 'webhook' });
        expect(post.requests[0]!.headers['X-MCP-Subscription-Id']).toBe(first.id);

        const others = [
            subscribed(await client(events, 'u2').subscribe({ arguments: { a: 1, b: { c: 2 } } })).id,
            subscribed(await alice.subscribe({ arguments: { a: 1, b: { c: 2 } }, url: OTHER_HOOK })).id,
            subscribed(await alice.subscribe({ name: 'f', arguments: { a: 1, b: { c: 2 } } })).id,
            subscribed(await alice.subscribe({ arguments: { a: 1, b: { c: 3 } } })).id
        ];
        expect(new Set([first.id, ...others]).size).toBe(5);
    });

    it('derives the id from the arguments as the client sent them, stores those, and gives the hooks the parsed ones', async () => {
        const onSubscribe = vi.fn();
        const store = new InMemoryWebhookSubscriptionStore();
        const { events } = replica({ webhookStore: store });
        events.registerEvent('e', { emitOnly: true, inputSchema: z.object({ a: z.number() }), payloadSchema: P, onSubscribe });
        const alice = client(events);
        const plain = subscribed(await alice.subscribe({ arguments: { a: 1 } }));
        const extra = subscribed(await alice.subscribe({ arguments: { a: 1, x: 2 } }));
        expect(plain.id).toBe(idOf(['u1', HOOK, 'e', { a: 1 }]));
        expect(extra.id).toBe(idOf(['u1', HOOK, 'e', { a: 1, x: 2 }]));
        expect(onSubscribe.mock.calls.map(([, args]) => args as unknown)).toEqual([{ a: 1 }, { a: 1 }]);
        expect((await store.get(extra.id))?.arguments).toEqual({ a: 1, x: 2 });

        // Unsubscribing one key leaves the other.
        resultOf(await alice.unsubscribe({ arguments: { a: 1 } }));
        expect((await stored(store)).map(record => record.id)).toEqual([extra.id]);
    });

    it('keeps the id when the schema gains a default, as after a restart with a new version', async () => {
        const before = replica();
        before.events.registerEvent('e', { emitOnly: true, inputSchema: z.object({ a: z.number() }), payloadSchema: P });
        const after = replica();
        after.events.registerEvent('e', {
            emitOnly: true,
            inputSchema: z.object({ a: z.number(), flag: z.boolean().default(false) }),
            payloadSchema: P
        });
        const { id } = subscribed(await client(before.events).subscribe({ arguments: { a: 1 } }));
        expect(subscribed(await client(after.events).subscribe({ arguments: { a: 1 } })).id).toBe(id);
    });

    it.each([
        [3_600_000, 1_800_000],
        [1000, 60_000],
        [null, 1_800_000],
        [undefined, 1_800_000]
    ])('grants ttlMs %s as %i', async (ttlMs, ms) => {
        const store = new InMemoryWebhookSubscriptionStore();
        const { events } = replica({ webhookStore: store });
        events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        const reply = subscribed(await client(events).subscribe({ ttlMs }));
        expect(reply.refreshBefore).toBe(new Date(Date.now() + ms).toISOString());
        expect((await store.get(reply.id))?.expiresAt).toBe(Date.now() + ms);
    });
});

describe('events/subscribe: creating', () => {
    it('checks the quota before verification and onSubscribe', async () => {
        const onSubscribe = vi.fn();
        const { events, post } = replica({ maxSubscriptions: 1 });
        events.registerEvent('e', { emitOnly: true, payloadSchema: P, onSubscribe });
        const alice = client(events);
        subscribed(await alice.subscribe({ arguments: { a: 1 } }));
        expect(errorOf(await alice.subscribe({ arguments: { a: 2 }, url: OTHER_HOOK }))).toMatchObject({
            code: -32_025,
            data: { limit: 'subscriptions', max: 1 }
        });
        expect(post.requests).toHaveLength(1);
        expect(onSubscribe).toHaveBeenCalledOnce();

        // A refresh is never refused, and the webhook subscription counts against poll too.
        subscribed(await alice.subscribe({ arguments: { a: 1 } }));
        expect(errorOf(await alice.rpc('events/poll', { name: 'e' }))).toMatchObject({ code: -32_025 });
    });

    it('counts a create from its quota check on, so concurrent creates cannot both pass it', async () => {
        let release!: () => void;
        const held = new Promise<void>(resolve => (release = resolve));
        let holdNext = true;
        const respond: Respond = async request => {
            if (isVerification(request) && holdNext) {
                holdNext = false;
                await held;
            }
            return echo()(request);
        };
        const onSubscribe = vi.fn();
        const { events, post } = replica({ maxSubscriptions: 1, respond });
        events.registerEvent('e', { emitOnly: true, payloadSchema: P, onSubscribe });
        const alice = client(events);
        const first = alice.subscribe({ arguments: { a: 1 } });
        await post.until(1);
        expect(errorOf(await alice.subscribe({ arguments: { a: 2 } }))).toMatchObject({
            code: -32_025,
            data: { limit: 'subscriptions', max: 1 }
        });
        release();
        subscribed(await first);
        expect(post.requests).toHaveLength(1);
        expect(onSubscribe).toHaveBeenCalledOnce();
    });

    it("lets another principal's subscribe to the same host wait for the verification in flight, then verify", async () => {
        let release!: () => void;
        const held = new Promise<void>(resolve => (release = resolve));
        let holdNext = true;
        const respond: Respond = async request => {
            if (isVerification(request) && holdNext) {
                holdNext = false;
                await held;
            }
            return echo()(request);
        };
        const store = new GatedStore();
        const { events, post } = replica({ webhookStore: store, respond });
        events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        const first = client(events, 'u1').subscribe();
        await post.until(1);
        // From its store read on, the second subscribe runs without a timer or I/O until it reaches the host's queue.
        const gate = store.hold('get');
        const second = client(events, 'u2').subscribe({ url: `${HOOK}/u2` });
        await gate.reached;
        gate.release();
        await settle();
        expect(post.requests).toHaveLength(1);

        release();
        expect(subscribed(await first).id).toMatch(SUB_ID);
        expect(subscribed(await second).id).toMatch(SUB_ID);
        expect(post.requests.filter(request => isVerification(request)).map(request => request.url)).toEqual([HOOK, `${HOOK}/u2`]);
    });

    it('holds a principal to its share and frees a place on unsubscribe, termination and expiry, while another principal subscribes', async () => {
        const { events } = replica({ maxSubscriptions: 4 });
        const handle = events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        const [alice, bob] = [client(events, 'alice'), client(events, 'bob')];
        const share = { code: -32_025, data: { limit: 'principalSubscriptions', max: 1 } };

        subscribed(await alice.subscribe({ arguments: { a: 1 } }));
        expect(errorOf(await alice.subscribe({ arguments: { a: 2 } }))).toMatchObject(share);
        subscribed(await bob.subscribe({ arguments: { a: 1 } }));
        // A refresh of the one alice holds is never refused.
        subscribed(await alice.subscribe({ arguments: { a: 1 } }));

        resultOf(await alice.unsubscribe({ arguments: { a: 1 } }));
        subscribed(await alice.subscribe({ arguments: { a: 2 }, ttlMs: 60_000 }));
        expect(errorOf(await alice.subscribe({ arguments: { a: 3 } }))).toMatchObject(share);
        await vi.advanceTimersByTimeAsync(60_000);
        subscribed(await alice.subscribe({ arguments: { a: 3 } }));
        await handle.terminate(new EventsError('forbidden', 'Forbidden'));
        subscribed(await alice.subscribe({ arguments: { a: 4 } }));
    });

    it('drops a subscribe cancelled while it waits for the host: no POST, no subscription, and the next waiter goes', async () => {
        let release!: () => void;
        const held = new Promise<void>(resolve => (release = resolve));
        let holdNext = true;
        const respond: Respond = async request => {
            if (isVerification(request) && holdNext) {
                holdNext = false;
                await held;
            }
            return echo()(request);
        };
        const onSubscribe = vi.fn();
        const store = new GatedStore();
        const { events, post, hook } = replica({ webhookStore: store, respond });
        events.registerEvent('e', { emitOnly: true, payloadSchema: P, onSubscribe });
        const first = client(events, 'u1').subscribe();
        await post.until(1);
        const gate = store.hold('get');
        const cancel = new AbortController();
        const cancelled = client(events, 'u2')
            .rpc(
                'events/subscribe',
                { name: 'e', delivery: { mode: 'webhook', url: `${HOOK}/u2`, secret: SECRET } },
                { signal: cancel.signal }
            )
            .catch((error: unknown) => error);
        await gate.reached;
        gate.release();
        await settle();
        const next = client(events, 'u3').subscribe({ url: `${HOOK}/u3` });
        await settle();
        cancel.abort();
        expect(await cancelled).toBeInstanceOf(Error);

        release();
        subscribed(await first);
        subscribed(await next);
        expect(post.requests.filter(request => isVerification(request)).map(request => request.url)).toEqual([HOOK, `${HOOK}/u3`]);
        expect(onSubscribe.mock.calls.map(([ctx]) => (ctx as EventContext).principal)).toEqual(['u1', 'u3']);
        expect((await stored(store)).map(record => record.principal).sort()).toEqual(['u1', 'u3']);
        expect(hook.state()).toMatchObject({ webhookExpiryTimers: 2 });
    });

    it('counts each webhook subscription once after its create', async () => {
        const { events } = replica({ maxSubscriptions: 8 });
        events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        const alice = client(events);
        subscribed(await alice.subscribe({ arguments: { a: 1 } }));
        subscribed(await alice.subscribe({ arguments: { a: 2 } }));
        expect(errorOf(await alice.subscribe({ arguments: { a: 3 } }))).toMatchObject({ code: -32_025 });
    });

    it.each(['verification', 'onSubscribe', 'termination', 'check'] as const)(
        'frees the quota of a create that fails at %s',
        async failure => {
            let failing = true;
            // True once, at `failure`: the first create fails there and the next one succeeds.
            const failNow = (at: typeof failure): boolean => {
                if (at !== failure || !failing) return false;
                failing = false;
                return true;
            };
            const respond: Respond = request =>
                isVerification(request) && failNow('verification') ? { status: 200, body: '{"challenge":"wrong"}' } : echo()(request);
            const { events, hook } = replica({ maxSubscriptions: 1, respond });
            const handle = events.registerEvent('e', {
                emitOnly: true,
                payloadSchema: P,
                onSubscribe: async ctx => {
                    if (failNow('onSubscribe')) throw new EventsError('forbidden', 'Forbidden');
                    if (failNow('termination')) await handle.terminate(revoked(), { subscriptionId: ctx.subscriptionId });
                }
            });
            events.registerEvent('t', {
                payloadSchema: P,
                check: () => {
                    if (failNow('check')) throw new Error('upstream down');
                    return { events: [], cursor: 'c0' };
                }
            });
            const name = failure === 'check' ? 't' : 'e';
            const alice = client(events);
            errorOf(await alice.subscribe({ name, arguments: { a: 1 } }));
            expect(hook.state()).toMatchObject({ webhookSubscriptions: 0, webhookExpiryTimers: 0 });
            // A failed verification is remembered for its principal and url, so that retry goes to another url.
            subscribed(await alice.subscribe({ name, arguments: { a: 2 }, url: failure === 'verification' ? OTHER_HOOK : HOOK }));
            expect(hook.state()).toMatchObject({ webhookExpiryTimers: 1 });
        }
    );

    it('stores nothing when verification fails', async () => {
        const onSubscribe = vi.fn();
        const store = new InMemoryWebhookSubscriptionStore();
        const { events, post, hook } = replica({ webhookStore: store, respond: () => ({ status: 200, body: '{"challenge":"wrong"}' }) });
        events.registerEvent('e', { emitOnly: true, payloadSchema: P, onSubscribe });
        expect(errorOf(await client(events).subscribe())).toMatchObject({ code: -32_027, data: { reason: 'challenge_failed' } });
        expect(post.requests).toHaveLength(1);
        expect(onSubscribe).not.toHaveBeenCalled();
        expect(await stored(store)).toEqual([]);
        expect(hook.state()).toMatchObject({ webhookSubscriptions: 0, webhookExpiryTimers: 0 });
    });

    it('refuses a subscribe whose sender rejects on the verification POST as connection_refused, reports the error, and answers a repeat from the failure memory without another POST', async () => {
        const onerror = vi.fn();
        const store = new InMemoryWebhookSubscriptionStore();
        const { events, post } = replica({ webhookStore: store, onerror, respond: () => Promise.reject(new Error('socket hang up')) });
        events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        const { subscribe } = client(events);

        const refused = { code: -32_027, data: { reason: 'connection_refused' } };
        expect(errorOf(await subscribe())).toMatchObject(refused);
        expect(onerror).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: 'socket hang up' }));
        expect(errorOf(await subscribe())).toMatchObject(refused);
        expect(post.requests).toHaveLength(1);
        expect(await stored(store)).toEqual([]);
    });

    it('forgets a create that onSubscribe refuses after verification', async () => {
        let refuse = true;
        const onUnsubscribe = vi.fn();
        const store = new InMemoryWebhookSubscriptionStore();
        const { events, post, hook } = replica({ webhookStore: store });
        events.registerEvent('e', {
            emitOnly: true,
            payloadSchema: P,
            onSubscribe: () => {
                if (refuse) throw new EventsError('forbidden', 'Forbidden', { reason: 'denied' });
            },
            onUnsubscribe
        });
        expect(errorOf(await client(events).subscribe())).toEqual({ code: -32_024, message: 'Forbidden', data: { reason: 'denied' } });
        expect(await stored(store)).toEqual([]);
        expect(hook.state()).toMatchObject({ webhookSubscriptions: 0, webhookExpiryTimers: 0 });
        expect(onUnsubscribe).not.toHaveBeenCalled();

        // The verification it added went with it, so the next create verifies again.
        refuse = false;
        subscribed(await client(events).subscribe());
        expect(post.requests.filter(request => isVerification(request))).toHaveLength(2);
    });

    it('starts an emit-only subscription at the buffer head, or replays the buffer since a cursor, truncated only past what it holds', async () => {
        const { events, post } = replica({ emitBuffer: { maxEvents: 2 } });
        const handle = events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        const alice = client(events);
        const fresh = subscribed(await alice.subscribe({ arguments: { k: 1 } }));
        expect(fresh).toMatchObject({ cursor: expect.any(String), truncated: false });
        await handle.emit({ eventId: 'evt_1', data: { n: 1 } });
        await handle.emit({ eventId: 'evt_2', data: { n: 2 } });
        const { cursor: afterFirst } = resultOf(
            await alice.rpc('events/poll', { name: 'e', cursor: fresh.cursor, maxEvents: 1 })
        ) as PollEventsResult;

        const resumed = subscribed(await alice.subscribe({ arguments: { k: 2 }, cursor: afterFirst }));
        expect(resumed).toMatchObject({ cursor: afterFirst, truncated: false });
        await handle.emit({ eventId: 'evt_3', data: { n: 3 } });
        // The buffer now holds evt_2 and evt_3 only, so the fresh cursor is behind it.
        const stale = subscribed(await alice.subscribe({ arguments: { k: 3 }, cursor: fresh.cursor }));
        expect(stale).toMatchObject({ cursor: afterFirst, truncated: true });
        const otherEpoch = subscribed(await alice.subscribe({ arguments: { k: 4 }, cursor: 'e00000000.0' }));
        expect(otherEpoch.truncated).toBe(true);

        // One verification, then k:1 live (3), k:2 replayed and live (2), k:3 and k:4 replayed (2 each).
        await post.until(10);
        await settle();
        expect(post.requests).toHaveLength(10);
        const delivered = (id: string) =>
            post
                .deliveries()
                .filter(request => request.headers['X-MCP-Subscription-Id'] === id)
                .map(request => bodyOf(request).eventId)
                .sort();
        expect(delivered(fresh.id)).toEqual(['evt_1', 'evt_2', 'evt_3']);
        expect(delivered(resumed.id)).toEqual(['evt_2', 'evt_3']);
        expect(delivered(stale.id)).toEqual(['evt_2', 'evt_3']);
        expect(delivered(otherEpoch.id)).toEqual(['evt_2', 'evt_3']);
    });

    it('a type without replay answers and delivers cursor null', async () => {
        const { events, post, hook } = replica();
        const handle = events.registerEvent('e', { emitOnly: true, replay: false, payloadSchema: P });
        const alice = client(events);
        const none = { cursor: null, truncated: false };
        expect(subscribed(await alice.subscribe())).toMatchObject(none);
        await handle.emit({ eventId: 'evt_1', data: { n: 1 } });
        await post.until(2);
        await settle();
        expect(bodyOf(post.deliveries()[0]!)).toMatchObject({ eventId: 'evt_1', cursor: null });

        // A create from a cursor replays nothing of the buffer, and a refresh answers no position.
        expect(subscribed(await alice.subscribe({ url: OTHER_HOOK, cursor: 'old', maxAgeMs: 1 }))).toMatchObject(none);
        expect(subscribed(await alice.subscribe({ cursor: 'old' }))).toMatchObject(none);
        await handle.emit({ eventId: 'evt_2', data: { n: 2 } });
        await post.until(5);
        await settle();
        // The two subscriptions' POSTs of `evt_2` reach the sender as their signatures finish, in either order, so the rows are grouped by subscription.
        const urls = [HOOK, OTHER_HOOK];
        expect(
            post
                .deliveries()
                .map(request => [request.url, bodyOf(request).eventId, bodyOf(request).cursor])
                .sort(([a], [b]) => urls.indexOf(a as string) - urls.indexOf(b as string))
        ).toEqual([
            [HOOK, 'evt_1', null],
            [HOOK, 'evt_2', null],
            [OTHER_HOOK, 'evt_2', null]
        ]);

        // A process that does not track the subscription answers its refresh the same.
        hook.restart();
        expect(subscribed(await alice.subscribe({ cursor: 'old' }))).toMatchObject(none);
    });

    it('reads an emit-only replay as it queues behind a fan-out in flight, so each event reaches it once and in order', async () => {
        const store = new GatedStore();
        const { events, post } = replica({ webhookStore: store });
        let resumed!: () => void;
        const queued = new Promise<void>(resolve => (resumed = resolve));
        const handle = events.registerEvent('e', {
            emitOnly: true,
            payloadSchema: P,
            onSubscribe: (_ctx, args) => {
                if (args.k === 2) resumed();
            }
        });
        const alice = client(events);
        const { cursor } = subscribed(await alice.subscribe({ arguments: { k: 1 } }));

        // The fan-out of `first` holds the type's queue while it lists the stored subscriptions.
        const gate = store.hold('listByName');
        await handle.emit({ eventId: 'first', data: { n: 1 } });
        await gate.reached;
        const resuming = alice.subscribe({ arguments: { k: 2 }, cursor });
        // After onSubscribe the resume reads its replay and queues behind that fan-out with no further wait.
        await queued;
        await settle();
        await handle.emit({ eventId: 'second', data: { n: 2 } });
        gate.release();
        const { id } = subscribed(await resuming);

        await post.until(5);
        await settle();
        expect(post.requests).toHaveLength(5);
        const sent = post.deliveries().filter(request => request.headers['X-MCP-Subscription-Id'] === id);
        expect(sent.map(request => bodyOf(request).eventId).sort()).toEqual(['first', 'second']);
        // `second` reached the engine behind the unsettled `first`, so its body carries the replay's start.
        const cursorOf = (eventId: string) => bodyOf(sent.find(request => bodyOf(request).eventId === eventId)!).cursor;
        expect(cursorOf('second')).toBe(cursor);
        expect(cursorOf('first')).not.toBe(cursor);
    });

    it('closes the pending fan-out pass on a subscribe, so an emit after its replay read finds the stored record', async () => {
        const store = new GatedStore();
        const { events, post } = replica({ webhookStore: store });
        let resumed!: () => void;
        const queued = new Promise<void>(resolve => (resumed = resolve));
        const handle = events.registerEvent('e', {
            emitOnly: true,
            payloadSchema: P,
            onSubscribe: (_ctx, args) => {
                if (args.k === 2) resumed();
            }
        });
        const alice = client(events);
        const { cursor } = subscribed(await alice.subscribe({ arguments: { k: 1 } }));

        // `a`'s pass is held at its listing, and `b` waits in the pending pass behind it.
        const gate = store.hold('listByName');
        await handle.emit({ eventId: 'a', data: { n: 1 } });
        await gate.reached;
        await handle.emit({ eventId: 'b', data: { n: 2 } });
        const resuming = alice.subscribe({ arguments: { k: 2 }, cursor });
        await queued;
        await settle();
        await handle.emit({ eventId: 'c', data: { n: 3 } });
        gate.release();
        const { id } = subscribed(await resuming);

        // The verification, `a`, `b` and `c` to k: 1, and to k: 2 `a` and `b` by replay and `c` by fan-out.
        await post.until(7);
        await settle();
        const sent = post.deliveries().filter(request => request.headers['X-MCP-Subscription-Id'] === id);
        expect(sent.map(request => bodyOf(request).eventId).sort()).toEqual(['a', 'b', 'c']);
    });

    it('replays a backlog of 50 events at most 10 POSTs at a time, starting them in position order', async () => {
        const answers: Array<() => void> = [];
        let inFlight = 0;
        let most = 0;
        const { events, post } = replica({
            respond: request =>
                isVerification(request)
                    ? echo()(request)
                    : new Promise(resolve => {
                          inFlight += 1;
                          most = Math.max(most, inFlight);
                          answers.push(() => {
                              inFlight -= 1;
                              resolve({ status: 200, body: '' });
                          });
                      })
        });
        const handle = events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        const alice = client(events);
        const { cursor } = resultOf(await alice.rpc('events/poll', { name: 'e', cursor: null })) as PollEventsResult;
        for (let n = 1; n <= 50; n++) await handle.emit({ eventId: `evt_${n}`, data: { n } });

        subscribed(await alice.subscribe({ cursor }));
        await post.until(11);
        await settle();
        expect(post.deliveries()).toHaveLength(10);
        // Each answer frees a slot for the next event, which starts before the next answer.
        for (let n = 0; n < 50; n++) {
            answers[n]!();
            await post.until(Math.min(12 + n, 51));
        }
        await settle();
        const replayed = post.deliveries().map(request => bodyOf(request).eventId);
        expect(replayed).toHaveLength(50);
        expect(replayed.slice(0, 10).sort()).toEqual(Array.from({ length: 10 }, (_, n) => `evt_${n + 1}`).sort());
        expect(replayed.slice(10)).toEqual(Array.from({ length: 40 }, (_, n) => `evt_${n + 11}`));
        expect(most).toBe(10);
    });

    it('delivers each event once across the seam between an emit-only replay and live fan-out', async () => {
        const store = new GatedStore();
        const { events, post } = replica({ webhookStore: store });
        const handle = events.registerEvent('e', { emitOnly: true, payloadSchema: P, transform: (_ctx, event) => event });
        const alice = client(events);
        const { cursor } = subscribed(await alice.subscribe({ arguments: { k: 1 } }));
        await handle.emit({ eventId: 'before', data: { n: 1 } });

        // An emit while the resumed subscription stores its record finds the record once it is stored.
        const gate = store.hold('put');
        const resuming = alice.subscribe({ arguments: { k: 2 }, cursor });
        await gate.reached;
        await handle.emit({ eventId: 'during', data: { n: 2 } });
        gate.release();
        const { id, truncated } = subscribed(await resuming);
        expect(truncated).toBe(false);
        await handle.emit({ eventId: 'after', data: { n: 3 } });

        await post.until(7);
        await settle();
        const sent = post.deliveries().filter(request => request.headers['X-MCP-Subscription-Id'] === id);
        expect(sent.map(request => bodyOf(request).eventId).sort()).toEqual(['after', 'before', 'during']);
    });
});

// A subscription whose receiver answered 503 to all five attempts of `lost`, so the event was abandoned; `heal()` makes it answer 200.
async function afterAnAbandonedEvent() {
    let healthy = false;
    const { events, post } = replica({ respond: echo(() => (healthy ? { status: 200, body: '' } : { status: 503, body: '' })) });
    const handle = events.registerEvent('e', { emitOnly: true, payloadSchema: P });
    const alice = client(events);
    subscribed(await alice.subscribe());
    await handle.emit({ eventId: 'lost', data: { n: 1 } });
    await post.until(2);
    for (const [index, delay] of [5000, 30_000, 120_000, 300_000].entries()) {
        await settle();
        await vi.advanceTimersByTimeAsync(delay);
        await post.until(index + 3);
    }
    await settle();
    const heal = (): void => {
        healthy = true;
    };
    return { handle, post, alice, heal };
}

describe('events/subscribe: refreshing', () => {
    it('refreshes idempotently and rotates the secret', async () => {
        const onSubscribe = vi.fn();
        const store = new InMemoryWebhookSubscriptionStore();
        const { events, post } = replica({ webhookStore: store });
        const handle = events.registerEvent('e', { emitOnly: true, payloadSchema: P, onSubscribe });
        const alice = client(events);
        const first = subscribed(await alice.subscribe({ ttlMs: 600_000 }));
        await vi.advanceTimersByTimeAsync(60_000);
        const next = generateWebhookSecret();
        const refreshed = subscribed(await alice.subscribe({ ttlMs: 600_000, secret: next }));
        expect(refreshed.id).toBe(first.id);
        expect(refreshed.refreshBefore).toBe(new Date(Date.now() + 600_000).toISOString());
        expect(refreshed.refreshBefore).not.toBe(first.refreshBefore);
        expect(onSubscribe).toHaveBeenCalledOnce();
        expect(post.requests).toHaveLength(1);
        expect(await store.get(first.id)).toMatchObject({
            secret: next,
            previousSecret: { secret: SECRET, expiresAt: Date.now() + 300_000 }
        });

        await handle.emit({ data: { n: 1 } });
        await post.until(2);
        const rotated = post.requests[1]!;
        expect(rotated.headers['webhook-signature']!.split(' ')).toHaveLength(2);
        expect(await verifies(rotated, next)).toBe(true);
        expect(await verifies(rotated, SECRET)).toBe(true);

        await vi.advanceTimersByTimeAsync(300_000);
        await handle.emit({ data: { n: 2 } });
        await post.until(3);
        const settled = post.requests[2]!;
        expect(settled.headers['webhook-signature']!.split(' ')).toHaveLength(1);
        expect(await verifies(settled, next)).toBe(true);
        expect(await verifies(settled, SECRET)).toBe(false);
    });

    it('reports deliveryStatus and the watermark on refresh', async () => {
        let answer: WebhookSendOutcome = { status: 500, body: '' };
        const store = new InMemoryWebhookSubscriptionStore();
        const a = replica({ webhookStore: store, respond: echo(() => answer) });
        const b = replica({ webhookStore: store });
        const handle = a.events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        b.events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        const alice = client(a.events);
        const first = subscribed(await alice.subscribe());
        expect(first).not.toHaveProperty('deliveryStatus');
        await handle.emit({ data: { n: 1 } });
        await a.post.until(2);
        await settle();

        const failing = subscribed(await alice.subscribe({ cursor: first.cursor }));
        expect(failing).toMatchObject({ id: first.id, cursor: first.cursor, truncated: false });
        expect(failing.deliveryStatus).toEqual({
            active: true,
            lastDeliveryAt: null,
            lastError: 'http_5xx',
            failedSince: new Date().toISOString()
        });

        answer = { status: 200, body: '' };
        await vi.advanceTimersByTimeAsync(5000);
        await a.post.until(3);
        await settle();
        const healthy = subscribed(await alice.subscribe({ cursor: first.cursor }));
        const { cursor: head } = resultOf(await alice.rpc('events/poll', { name: 'e', cursor: null })) as PollEventsResult;
        expect(healthy.cursor).toBe(head);
        expect(healthy.cursor).not.toBe(first.cursor);
        expect(healthy.deliveryStatus).toEqual({ active: true, lastDeliveryAt: new Date().toISOString(), lastError: null });

        // A replica that holds no delivery state for it and cannot serve the client's cursor answers a gap at its own buffer head, and no deliveryStatus.
        const { cursor: elsewhereHead } = resultOf(
            await client(b.events).rpc('events/poll', { name: 'e', cursor: null })
        ) as PollEventsResult;
        const elsewhere = subscribed(await client(b.events).subscribe({ cursor: 'client-cursor' }));
        expect(elsewhere).toMatchObject({ id: first.id, cursor: elsewhereHead, truncated: true });
        expect(elsewhere).not.toHaveProperty('deliveryStatus');
    });

    it('answers the first refresh after a restart truncated: true at the buffer head, for an emit the old process had not delivered, and its retry after a lost answer too', async () => {
        const store = new InMemoryWebhookSubscriptionStore();
        // The receiver refuses every event, so the one emitted before the restart is never acknowledged.
        const { events, post, hook } = replica({ webhookStore: store, respond: echo(() => ({ status: 503, body: '' })) });
        const handle = events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        const alice = client(events);
        const first = subscribed(await alice.subscribe());
        await handle.emit({ data: { n: 1 } });
        await post.until(2);
        await settle();
        expect(subscribed(await alice.subscribe({ cursor: first.cursor }))).toMatchObject({ cursor: first.cursor, truncated: false });

        hook.restart();
        const { cursor: head } = resultOf(await alice.rpc('events/poll', { name: 'e', cursor: null })) as PollEventsResult;
        expect(head).not.toBe(first.cursor);
        const refreshed = subscribed(await alice.subscribe({ cursor: first.cursor }));
        expect(refreshed).toMatchObject({ id: first.id, cursor: head, truncated: true });
        // That answer was lost: the client refreshes again with the cursor it had, and is told again.
        expect(subscribed(await alice.subscribe({ cursor: first.cursor }))).toMatchObject({ cursor: head, truncated: true });
        expect(subscribed(await alice.subscribe({ cursor: refreshed.cursor }))).toMatchObject({ cursor: head, truncated: false });
        expect(subscribed(await alice.subscribe({ cursor: first.cursor }))).toMatchObject({ cursor: head, truncated: false });
    });

    it('reports a restart once, by a gap envelope after the first acknowledged delivery, when that comes before any refresh', async () => {
        const store = new InMemoryWebhookSubscriptionStore();
        let refuse = true;
        const { events, post, hook } = replica({ webhookStore: store, respond: echo(() => ({ status: refuse ? 503 : 200, body: '' })) });
        const handle = events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        const alice = client(events);
        const first = subscribed(await alice.subscribe());
        await handle.emit({ eventId: 'lost', data: { n: 1 } });
        await post.until(2);
        await settle();

        // The new process starts after the subscription was created; its first delivery is acknowledged before any refresh.
        await vi.advanceTimersByTimeAsync(1000);
        hook.restart();
        refuse = false;
        await handle.emit({ eventId: 'after', data: { n: 2 } });
        await post.until(4);
        await settle();
        const sent = post.requests.slice(2).map(request => bodyOf(request));
        expect(sent.map(body => body.eventId ?? body.type)).toEqual(['after', 'gap']);
        expect(sent[1]).toEqual({ type: 'gap', cursor: sent[0]!.cursor });

        // The envelope told of the restart: no refresh reports it again, whatever cursor it carries.
        expect(subscribed(await alice.subscribe({ cursor: first.cursor }))).toMatchObject({ cursor: sent[0]!.cursor, truncated: false });
        expect(subscribed(await alice.subscribe({ cursor: sent[0]!.cursor as string }))).toMatchObject({ truncated: false });
        await handle.emit({ eventId: 'later', data: { n: 3 } });
        await post.until(5);
        await settle();
        expect(post.requests.slice(2).map(request => bodyOf(request).eventId ?? bodyOf(request).type)).toEqual(['after', 'gap', 'later']);
    });

    it('reports a restart once, in the refresh answer, when the refresh comes first, and sends no gap envelope after the deliveries that follow', async () => {
        const store = new InMemoryWebhookSubscriptionStore();
        const { events, post, hook } = replica({ webhookStore: store });
        const handle = events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        const alice = client(events);
        const first = subscribed(await alice.subscribe());
        await post.until(1);

        await vi.advanceTimersByTimeAsync(1000);
        hook.restart();
        const refreshed = subscribed(await alice.subscribe({ cursor: first.cursor }));
        expect(refreshed).toMatchObject({ truncated: true });
        await handle.emit({ eventId: 'after', data: { n: 1 } });
        await post.until(2);
        await settle();
        expect(post.deliveries().map(request => bodyOf(request).eventId ?? bodyOf(request).type)).toEqual(['after']);
        expect(subscribed(await alice.subscribe({ cursor: refreshed.cursor }))).toMatchObject({ truncated: false });
    });

    it('lets a refresh gap answer tell the restart mark of a delivery not yet acknowledged, so no gap envelope follows', async () => {
        const store = new InMemoryWebhookSubscriptionStore();
        let refuse = false;
        const { events, post, hook } = replica({ webhookStore: store, respond: echo(() => ({ status: refuse ? 503 : 200, body: '' })) });
        const handle = events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        const alice = client(events);
        const first = subscribed(await alice.subscribe());
        await post.until(1);

        await vi.advanceTimersByTimeAsync(1000);
        hook.restart();
        refuse = true;
        await handle.emit({ eventId: 'after', data: { n: 1 } });
        await post.until(2);
        await settle();
        // The client never got the event, so it refreshes with the cursor it had.
        expect(subscribed(await alice.subscribe({ cursor: first.cursor }))).toMatchObject({ truncated: true });
        refuse = false;
        await vi.advanceTimersByTimeAsync(5000);
        await post.until(3);
        await settle();
        expect(post.deliveries().map(request => bodyOf(request).eventId ?? bodyOf(request).type)).toEqual(['after', 'after']);
    });

    it('reports no gap for a subscription created after the delivering process started, and one once that process restarts', async () => {
        // Real timers: a gap envelope would follow the acknowledgement off any fake clock.
        vi.useRealTimers();
        const quiet = () => new Promise(resolve => setTimeout(resolve, 200));
        const store = new InMemoryWebhookSubscriptionStore();
        const [a, b] = [replica({ webhookStore: store }), replica({ webhookStore: store })];
        a.events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        const handle = b.events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        await new Promise(resolve => setTimeout(resolve, 5));
        subscribed(await client(a.events).subscribe());
        await handle.emit({ eventId: 'from-b', data: { n: 1 } });
        await b.post.until(1);
        await quiet();
        expect(b.post.requests.map(request => bodyOf(request).eventId ?? bodyOf(request).type)).toEqual(['from-b']);

        await new Promise(resolve => setTimeout(resolve, 5));
        b.hook.restart();
        await handle.emit({ eventId: 'after-restart', data: { n: 2 } });
        await b.post.until(3);
        await quiet();
        expect(b.post.requests.map(request => bodyOf(request).eventId ?? bodyOf(request).type)).toEqual(['from-b', 'after-restart', 'gap']);
    });

    it('answers refreshes alternating between two replicas, each given the cursor the client adopted, with at most one gap from each', async () => {
        const store = new InMemoryWebhookSubscriptionStore();
        const [a, b] = [replica({ webhookStore: store }), replica({ webhookStore: store })];
        const handle = a.events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        b.events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        const [onA, onB] = [client(a.events), client(b.events)];
        let { cursor } = subscribed(await onA.subscribe());
        const gaps = { a: 0, b: 0 };
        for (let round = 1; round <= 3; round++) {
            // An emit on the first replica is delivered, and the client adopts the cursor it carries.
            await handle.emit({ data: { n: round } });
            await a.post.until(1 + round);
            await settle();
            cursor = bodyOf(a.post.deliveries().at(-1)!).cursor as string;
            const atB = subscribed(await onB.subscribe({ cursor }));
            if (atB.truncated) gaps.b += 1;
            const atA = subscribed(await onA.subscribe({ cursor: atB.cursor }));
            if (atA.truncated) gaps.a += 1;
            cursor = atA.cursor;
        }
        expect(gaps).toEqual({ a: 0, b: 1 });
    });

    it('answers a quiet alternation between two replicas with one gap from the second and one repeat, as a retry after a lost answer brings back its first cursor', async () => {
        const store = new InMemoryWebhookSubscriptionStore();
        const [a, b] = [replica({ webhookStore: store }), replica({ webhookStore: store })];
        for (const { events } of [a, b]) events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        const [onA, onB] = [client(a.events), client(b.events)];
        let { cursor } = subscribed(await onA.subscribe());
        const answers: Array<['a' | 'b', boolean]> = [];
        for (let round = 1; round <= 4; round++) {
            for (const [name, on] of [
                ['b', onB],
                ['a', onA]
            ] as const) {
                const answer = subscribed(await on.subscribe({ cursor }));
                answers.push([name, answer.truncated === true]);
                cursor = answer.cursor;
            }
        }
        // Nothing moves the first replica's cursor, so the second replica's next refresh carries its first cursor again.
        expect(answers.filter(([, truncated]) => truncated)).toEqual([
            ['b', true],
            ['b', true]
        ]);
        expect(answers.slice(0, 4)).toEqual([
            ['b', true],
            ['a', false],
            ['b', true],
            ['a', false]
        ]);
    });

    it('answers the first refresh after a restart at the watermark of the deliveries an emit started there: truncated: true for a cursor of the old buffer, false for one of this buffer', async () => {
        const store = new InMemoryWebhookSubscriptionStore();
        const { events, post, hook } = replica({ webhookStore: store });
        const handle = events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        const [alice, bob] = [client(events, 'u1'), client(events, 'u2')];
        const before = subscribed(await alice.subscribe());
        subscribed(await bob.subscribe());
        await post.until(2);

        hook.restart();
        await handle.emit({ eventId: 'after', data: { n: 1 } });
        await post.until(4);
        await settle();
        const cursors = post.deliveries().map(request => bodyOf(request).cursor);
        expect(new Set(cursors).size).toBe(1);
        const [delivered] = cursors as [string];
        expect(delivered).not.toBe(before.cursor);

        expect(subscribed(await alice.subscribe({ cursor: before.cursor }))).toMatchObject({ cursor: delivered, truncated: true });
        expect(subscribed(await bob.subscribe({ cursor: delivered }))).toMatchObject({ cursor: delivered, truncated: false });
    });

    it('answers refreshes after an abandoned event with truncated: true until one carries the cursor such an answer returned, and then sends no gap envelope for it', async () => {
        const { handle, post, alice, heal } = await afterAnAbandonedEvent();
        const refreshed = subscribed(await alice.subscribe());
        expect(refreshed).toMatchObject({ truncated: true, cursor: expect.any(String) });
        // That answer was lost: the client refreshes again with the cursor it had.
        expect(subscribed(await alice.subscribe())).toMatchObject({ truncated: true, cursor: refreshed.cursor });
        expect(subscribed(await alice.subscribe({ cursor: refreshed.cursor }))).toMatchObject({ truncated: false });

        heal();
        await handle.emit({ eventId: 'kept', data: { n: 2 } });
        await post.until(7);
        await settle();
        expect(post.deliveries().map(request => bodyOf(request).eventId ?? bodyOf(request).type)).toEqual([
            'lost',
            'lost',
            'lost',
            'lost',
            'lost',
            'kept'
        ]);
        expect(subscribed(await alice.subscribe())).toMatchObject({ truncated: false });
    });

    it('tells the subscriber of an abandoned event by a gap envelope when the truncated answer was lost and an event moved its cursor', async () => {
        const { handle, post, alice, heal } = await afterAnAbandonedEvent();
        expect(subscribed(await alice.subscribe())).toMatchObject({ truncated: true });

        // The answer was lost; meanwhile the receiver recovers and acknowledges the next event, which moves the client's cursor.
        heal();
        await handle.emit({ eventId: 'kept', data: { n: 2 } });
        await post.until(8);
        await settle();
        const kept = post.deliveries().find(request => bodyOf(request).eventId === 'kept')!;
        expect(
            post
                .deliveries()
                .filter(request => bodyOf(request).type === 'gap')
                .map(request => bodyOf(request))
        ).toEqual([{ type: 'gap', cursor: bodyOf(kept).cursor }]);
        // The client's retry carries that cursor; the acknowledged envelope already told it of the gap.
        expect(subscribed(await alice.subscribe({ cursor: bodyOf(kept).cursor as string }))).toMatchObject({ truncated: false });
    });

    it('reports a suspension on the refresh that ends it', async () => {
        const { events, post } = replica({ respond: echo(() => ({ status: 503, body: '' })) });
        const handle = events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        const alice = client(events);
        subscribed(await alice.subscribe());
        for (let n = 1; n <= 100; n++) await handle.emit({ data: { n } });
        await post.until(101);
        await settle();
        expect(subscribed(await alice.subscribe()).deliveryStatus).toMatchObject({ active: false, lastError: 'http_5xx' });
        expect(subscribed(await alice.subscribe()).deliveryStatus).toMatchObject({ active: true, lastError: 'http_5xx' });
    });
});

describe('events/unsubscribe', () => {
    it('unsubscribes by key and reports unknown keys', async () => {
        const onUnsubscribe = vi.fn();
        const store = new InMemoryWebhookSubscriptionStore();
        const { events, hook } = replica({ webhookStore: store });
        events.registerEvent('e', { emitOnly: true, payloadSchema: P, onUnsubscribe });
        const alice = client(events);
        const { id } = subscribed(await alice.subscribe({ arguments: { a: 1 } }));
        const unknown = { code: -32_023, data: { kind: 'subscription' } };
        expect(errorOf(await client(events, 'u2').unsubscribe({ arguments: { a: 1 } }))).toMatchObject(unknown);
        expect(errorOf(await alice.unsubscribe({ arguments: { a: 2 } }))).toMatchObject(unknown);
        expect(errorOf(await alice.unsubscribe({ arguments: { a: 1 }, url: OTHER_HOOK }))).toMatchObject(unknown);
        expect(onUnsubscribe).not.toHaveBeenCalled();

        const { _meta, ...done } = resultOf(await alice.unsubscribe({ arguments: { a: 1 } }));
        expect(done).toEqual({ resultType: 'complete' });
        expect(onUnsubscribe).toHaveBeenCalledOnce();
        const [ctx, args] = onUnsubscribe.mock.calls[0]! as [EventContext, unknown];
        expect(ctx).toMatchObject({ name: 'e', subscriptionId: id, principal: 'u1', mode: 'webhook' });
        expect(ctx.signal.aborted).toBe(true);
        expect(args).toEqual({ a: 1 });
        expect(await store.get(id)).toBeUndefined();
        expect(hook.state()).toMatchObject({ webhookSubscriptions: 0, webhookExpiryTimers: 0 });

        expect(errorOf(await alice.unsubscribe({ arguments: { a: 1 } }))).toMatchObject(unknown);
        expect(onUnsubscribe).toHaveBeenCalledOnce();
    });
});

describe('several replicas sharing one store', () => {
    it('expires without refresh and follows a refresh made on another replica', async () => {
        const store = new InMemoryWebhookSubscriptionStore();
        const a = replica({ webhookStore: store });
        const b = replica({ webhookStore: store });
        const onA = vi.fn();
        const onB = vi.fn();
        a.events.registerEvent('e', { emitOnly: true, payloadSchema: P, onUnsubscribe: onA });
        b.events.registerEvent('e', { emitOnly: true, payloadSchema: P, onUnsubscribe: onB });

        const lapsing = subscribed(await client(a.events).subscribe({ arguments: { k: 1 }, ttlMs: 60_000 }));
        await vi.advanceTimersByTimeAsync(59_999);
        expect(await store.get(lapsing.id)).toBeDefined();
        await vi.advanceTimersByTimeAsync(1);
        expect(await store.get(lapsing.id)).toBeUndefined();
        expect(onA).toHaveBeenCalledOnce();
        expect(onA.mock.calls[0]![0]).toMatchObject({ subscriptionId: lapsing.id, mode: 'webhook' });
        expect(a.hook.state()).toMatchObject({ webhookSubscriptions: 0, webhookExpiryTimers: 0 });

        const kept = subscribed(await client(a.events).subscribe({ arguments: { k: 2 }, ttlMs: 60_000 }));
        await vi.advanceTimersByTimeAsync(30_000);
        subscribed(await client(b.events).subscribe({ arguments: { k: 2 }, ttlMs: 60_000 }));
        await vi.advanceTimersByTimeAsync(30_000);
        expect(await store.get(kept.id)).toBeDefined();
        expect(onA).toHaveBeenCalledOnce();
        expect(onB).not.toHaveBeenCalled();
        expect(a.hook.state().webhookExpiryTimers).toBe(1);

        // At the refreshed grant both replicas look again; one deletes the record and runs onUnsubscribe.
        await vi.advanceTimersByTimeAsync(30_000);
        expect(await store.get(kept.id)).toBeUndefined();
        expect(onA.mock.calls.length + onB.mock.calls.length).toBe(2);
        expect(a.hook.state().webhookExpiryTimers + b.hook.state().webhookExpiryTimers).toBe(0);
    });

    it.each(['get', 'delete'] as const)(
        'arms the expiry timer again after the store %s fails at expiry, so the watch ends, onUnsubscribe runs once and its slot is freed',
        async method => {
            const store = new FailingStore();
            const onerror = vi.fn();
            const onUnsubscribe = vi.fn();
            const { events, hook } = replica({ webhookStore: store, onerror, maxSubscriptions: 1 });
            events.registerEvent('e', { emitOnly: true, payloadSchema: P, onUnsubscribe });
            const alice = client(events);
            const { id } = subscribed(await alice.subscribe({ ttlMs: 60_000 }));
            store.failNext(method);
            await vi.advanceTimersByTimeAsync(60_000);
            expect(onerror).toHaveBeenCalledOnce();
            expect(onerror).toHaveBeenCalledWith(expect.objectContaining({ message: `store ${method} failed` }));
            expect(onUnsubscribe).not.toHaveBeenCalled();
            expect(hook.state().webhookExpiryTimers).toBe(1);

            // The retry a minute later finds the store answering.
            await vi.advanceTimersByTimeAsync(60_000);
            expect(onUnsubscribe).toHaveBeenCalledOnce();
            expect(onUnsubscribe.mock.calls[0]![0]).toMatchObject({ subscriptionId: id, mode: 'webhook' });
            expect(await store.get(id)).toBeUndefined();
            expect(hook.state()).toMatchObject({ webhookSubscriptions: 0, webhookExpiryTimers: 0 });
            subscribed(await alice.subscribe({ url: OTHER_HOOK }));
            expect(onerror).toHaveBeenCalledOnce();
        }
    );

    it('counts no watch past its expiry whose timer has not fired, and reads its record then, so an expired subscription ends and frees its place', async () => {
        const store = new InMemoryWebhookSubscriptionStore();
        const onUnsubscribe = vi.fn();
        const { events, hook } = replica({ webhookStore: store, maxSubscriptions: 1 });
        events.registerEvent('e', { emitOnly: true, payloadSchema: P, onUnsubscribe });
        const alice = client(events);
        const { id } = subscribed(await alice.subscribe({ ttlMs: 60_000 }));

        // The clock passes the grant without running a timer, as on a runtime that drops a request's timers once it is answered.
        vi.setSystemTime(Date.now() + 60_000);
        subscribed(await alice.subscribe({ url: OTHER_HOOK }));
        await settle();
        expect(onUnsubscribe).toHaveBeenCalledOnce();
        expect(onUnsubscribe.mock.calls[0]![0]).toMatchObject({ subscriptionId: id, mode: 'webhook' });
        expect(await store.get(id)).toBeUndefined();
        expect(hook.state().webhookExpiryTimers).toBe(1);
    });

    it('counts a watch past its expiry again once the read its count queued finds the record refreshed on another replica', async () => {
        const store = new InMemoryWebhookSubscriptionStore();
        const onUnsubscribe = vi.fn();
        const a = replica({ webhookStore: store, maxSubscriptions: 2 });
        const b = replica({ webhookStore: store });
        a.events.registerEvent('e', { emitOnly: true, payloadSchema: P, onUnsubscribe });
        b.events.registerEvent('e', { emitOnly: true, payloadSchema: P, onUnsubscribe });
        const { id } = subscribed(await client(a.events).subscribe({ ttlMs: 60_000 }));
        await vi.advanceTimersByTimeAsync(30_000);
        subscribed(await client(b.events).subscribe({ ttlMs: 60_000 }));

        // Past the expiry A last read, without its timer: A's count leaves the watch out and reads the record, which B moved on.
        vi.setSystemTime(Date.now() + 30_000);
        const anonymous = client(a.events, null);
        resultOf(await anonymous.rpc('events/poll', { name: 'e', arguments: { k: 1 } }));
        await settle();
        expect(await store.get(id)).toBeDefined();
        expect(onUnsubscribe).not.toHaveBeenCalled();
        expect(errorOf(await anonymous.rpc('events/poll', { name: 'e', arguments: { k: 2 } }))).toMatchObject({
            code: -32_025,
            data: { limit: 'subscriptions', max: 2 }
        });
    });

    it('counts toward maxSubscriptions only the webhook subscriptions a replica created, so one that answers the refreshes of many keeps its places', async () => {
        const store = new InMemoryWebhookSubscriptionStore();
        const a = replica({ webhookStore: store });
        const b = replica({ webhookStore: store, maxSubscriptions: 8 });
        a.events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        b.events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        const principals = ['u1', 'u2', 'u3', 'u4', 'u5', 'u6'];
        for (const principal of principals) subscribed(await client(a.events, principal).subscribe());
        for (const principal of principals) subscribed(await client(b.events, principal).subscribe());
        expect(b.hook.state().webhookExpiryTimers).toBe(6);

        // B's eight places are all free; u1, with one subscription B serves, is under its share of two.
        const creators = ['u1', 'v2', 'v3', 'v4', 'v5', 'v6', 'v7', 'v8'];
        for (const principal of creators) subscribed(await client(b.events, principal).subscribe({ arguments: { k: 2 } }));
        expect(errorOf(await client(b.events, 'v9').subscribe({ arguments: { k: 2 } }))).toMatchObject({
            code: -32_025,
            data: { limit: 'subscriptions', max: 8 }
        });
    });

    it('holds a principal to its share of webhook subscriptions after a restart over a durable store, counting those refreshed since, but not toward its poll and push', async () => {
        const store = new InMemoryWebhookSubscriptionStore();
        const { events, hook } = replica({ webhookStore: store, maxSubscriptions: 8 });
        events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        const [alice, bob] = [client(events, 'alice'), client(events, 'bob')];
        const share = { code: -32_025, data: { limit: 'principalSubscriptions', max: 2 } };
        for (const k of [1, 2]) subscribed(await alice.subscribe({ arguments: { k } }));
        expect(errorOf(await alice.subscribe({ arguments: { k: 3 } }))).toMatchObject(share);

        // The new process serves both once her client refreshes them, though it did not create them.
        hook.restart();
        for (const k of [1, 2]) subscribed(await alice.subscribe({ arguments: { k } }));
        expect(errorOf(await alice.subscribe({ arguments: { k: 3 } }))).toMatchObject(share);
        for (const k of [1, 2]) subscribed(await alice.subscribe({ arguments: { k } }));
        subscribed(await bob.subscribe({ arguments: { k: 1 } }));

        // Her poll and push are not charged for them.
        resultOf(await alice.rpc('events/poll', { name: 'e' }));
        const stream = new AbortController();
        const authInfo = { token: 'tok', clientId: 'app', scopes: [], extra: { sub: 'alice' } };
        const response = await serve(events, { authInfo }).post(
            { jsonrpc: '2.0', id: 1, method: 'events/stream', params: { name: 'e' } },
            { signal: stream.signal }
        );
        const { value: active } = await readFrames(response).next();
        expect(active).toMatchObject({ method: 'notifications/events/active' });
        stream.abort();
    });

    it('delivers an emit made on another replica', async () => {
        const store = new InMemoryWebhookSubscriptionStore();
        const a = replica({ webhookStore: store });
        const b = replica({ webhookStore: store });
        a.events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        const handle = b.events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        const { id } = subscribed(await client(a.events).subscribe());
        await handle.emit({ eventId: 'evt_1', data: { n: 1 } });
        await b.post.until(1);
        await settle();
        expect(b.post.requests).toHaveLength(1);
        const [delivery] = b.post.requests;
        expect(delivery!.url).toBe(HOOK);
        expect(delivery!.headers['X-MCP-Subscription-Id']).toBe(id);
        expect(bodyOf(delivery!)).toMatchObject({ eventId: 'evt_1', name: 'e', data: { n: 1 }, cursor: expect.any(String) });
        expect(await verifies(delivery!, SECRET)).toBe(true);
        expect(a.post.deliveries()).toEqual([]);
    });

    it('a process started after the subscription sends no gap envelope for a type without replay', async () => {
        const store = new InMemoryWebhookSubscriptionStore();
        const a = replica({ webhookStore: store });
        a.events.registerEvent('e', { emitOnly: true, replay: false, payloadSchema: P });
        const created = subscribed(await client(a.events).subscribe());

        // The second process starts after the subscription was created, and its first delivery is acknowledged.
        await vi.advanceTimersByTimeAsync(1000);
        const b = replica({ webhookStore: store });
        const handle = b.events.registerEvent('e', { emitOnly: true, replay: false, payloadSchema: P });
        await handle.emit({ eventId: 'event', data: { n: 1 } });
        await b.post.until(1);
        await settle();
        await vi.advanceTimersByTimeAsync(1000);
        expect(b.post.requests.map(request => bodyOf(request).eventId ?? bodyOf(request).type)).toEqual(['event']);
        expect(bodyOf(b.post.requests[0]!).cursor).toBeNull();
        expect(subscribed(await client(b.events).subscribe({ cursor: created.cursor }))).toMatchObject({
            id: created.id,
            cursor: null,
            truncated: false
        });
    });

    it('ends a suspension on A when B serves the refresh: A delivers its next emit and what it parked', async () => {
        let healthy = false;
        const store = new InMemoryWebhookSubscriptionStore();
        const a = replica({ webhookStore: store, respond: echo(() => (healthy ? { status: 200, body: '' } : { status: 503, body: '' })) });
        const b = replica({ webhookStore: store });
        const handle = a.events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        b.events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        const { id } = subscribed(await client(a.events).subscribe());
        // 100 failed attempts suspend delivery on A.
        for (let n = 1; n <= 100; n++) await handle.emit({ data: { n } });
        const sent = 101;
        await a.post.until(sent);
        await settle();
        await handle.emit({ eventId: 'parked', data: { n: 101 } });
        await settle();
        expect(a.post.requests).toHaveLength(sent);

        // A second later, before any retry is due, B serves the refresh.
        healthy = true;
        await vi.advanceTimersByTimeAsync(1000);
        const before = (await store.get(id))!.expiresAt;
        subscribed(await client(b.events).subscribe());
        expect((await store.get(id))!.expiresAt).toBeGreaterThan(before);
        await handle.emit({ eventId: 'after', data: { n: 102 } });
        await a.post.until(sent + 2);
        await settle();
        expect(
            a.post.requests
                .slice(sent)
                .map(request => bodyOf(request).eventId)
                .sort()
        ).toEqual(['after', 'parked']);
        expect(b.post.requests).toHaveLength(0);
        // A's own refresh now finds delivery active.
        expect(subscribed(await client(a.events).subscribe()).deliveryStatus).toMatchObject({ active: true, lastError: null });
    });

    it('stops retries on A after an unsubscribe on B', async () => {
        const store = new InMemoryWebhookSubscriptionStore();
        const a = replica({ webhookStore: store, respond: echo(() => ({ status: 500, body: '' })) });
        const b = replica({ webhookStore: store });
        const onA = vi.fn();
        const onB = vi.fn();
        const handle = a.events.registerEvent('e', { emitOnly: true, payloadSchema: P, onUnsubscribe: onA });
        b.events.registerEvent('e', { emitOnly: true, payloadSchema: P, onUnsubscribe: onB });
        subscribed(await client(a.events).subscribe());
        await handle.emit({ data: { n: 1 } });
        await a.post.until(2);
        await settle();

        resultOf(await client(b.events).unsubscribe());
        expect(onB).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(600_000);
        expect(a.post.requests).toHaveLength(2);
        expect(a.hook.state().webhookSubscriptions).toBe(0);

        // A's timer finds the record gone at the grant and lets it go without a second onUnsubscribe.
        await vi.advanceTimersByTimeAsync(1_800_000);
        expect(a.hook.state().webhookExpiryTimers).toBe(0);
        expect(onA).not.toHaveBeenCalled();
    });

    it('drops what a replica that only delivers holds for a subscription at its expiry once it ended elsewhere', async () => {
        const store = new InMemoryWebhookSubscriptionStore();
        const a = replica({ webhookStore: store });
        const b = replica({ webhookStore: store });
        a.events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        const handle = b.events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        const alice = client(a.events);
        const ids: string[] = [];
        for (const k of [1, 2, 3, 4]) ids.push(subscribed(await alice.subscribe({ arguments: { k }, ttlMs: 60_000 })).id);
        await handle.emit({ data: { n: 1 } });
        await b.post.until(4);
        await settle();
        expect(b.hook.state()).toMatchObject({ webhookSubscriptions: 4, webhookExpiryTimers: 0 });

        // k: 1 unsubscribed on A, k: 2 dropped by the store, k: 3 created again, k: 4 refreshed.
        resultOf(await alice.unsubscribe({ arguments: { k: 1 } }));
        await store.delete(ids[1]!);
        await vi.advanceTimersByTimeAsync(1000);
        resultOf(await alice.unsubscribe({ arguments: { k: 3 } }));
        subscribed(await alice.subscribe({ arguments: { k: 3 }, ttlMs: 60_000 }));
        await vi.advanceTimersByTimeAsync(29_000);
        subscribed(await alice.subscribe({ arguments: { k: 4 }, ttlMs: 60_000 }));
        expect(b.hook.state().webhookSubscriptions).toBe(4);

        await vi.advanceTimersByTimeAsync(30_000);
        expect(b.hook.state().webhookSubscriptions).toBe(1);
        await vi.advanceTimersByTimeAsync(30_000);
        expect(b.hook.state().webhookSubscriptions).toBe(0);
        expect(b.post.deliveries()).toHaveLength(4);
    });

    it('starts what a replica that only delivers holds again for a subscription created again elsewhere, and keeps it past the old expiry', async () => {
        const held: Array<() => void> = [];
        let holding = false;
        const store = new InMemoryWebhookSubscriptionStore();
        const a = replica({ webhookStore: store });
        const b = replica({
            webhookStore: store,
            respond: () =>
                holding ? new Promise(resolve => held.push(() => resolve({ status: 200, body: '' }))) : { status: 200, body: '' }
        });
        a.events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        const handle = b.events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        const alice = client(a.events);
        subscribed(await alice.subscribe({ ttlMs: 60_000 }));
        await handle.emit({ eventId: 'evt_1', data: { n: 1 } });
        await b.post.until(1);
        await settle();

        // Created again on A, with a longer grant; B delivers to the new record and the receiver holds the POST.
        await vi.advanceTimersByTimeAsync(1000);
        resultOf(await alice.unsubscribe());
        subscribed(await alice.subscribe({ ttlMs: 120_000 }));
        holding = true;
        await handle.emit({ eventId: 'evt_2', data: { n: 2 } });
        await b.post.until(2);
        await settle();

        // Past the old record's expiry, B still holds the delivery in flight, so the watermark stays behind it.
        await vi.advanceTimersByTimeAsync(59_500);
        expect(b.hook.state().webhookSubscriptions).toBe(1);
        expect(b.post.requests[1]!.signal.aborted).toBe(false);
        await handle.emit({ eventId: 'evt_3', data: { n: 3 } });
        await b.post.until(3);
        await settle();
        const [first, , third] = b.post.requests.map(request => bodyOf(request));
        expect(third).toMatchObject({ eventId: 'evt_3', cursor: first!.cursor });
        for (const answer of held.splice(0)) answer();
        await settle();
        expect(b.hook.state().webhookSubscriptions).toBe(1);

        // At the new record's expiry it goes.
        await vi.advanceTimersByTimeAsync(60_499);
        expect(b.hook.state().webhookSubscriptions).toBe(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(b.hook.state().webhookSubscriptions).toBe(0);
    });

    it('stores the arguments as the client sent them, and hands every callback the schema output through a store that keeps JSON', async () => {
        const store = new JsonStore();
        const a = replica({ webhookStore: store });
        const b = replica({ webhookStore: store });
        const checked: unknown[] = [];
        const unsubscribed: unknown[] = [];
        const tags = z.object({ tags: z.array(z.string()).transform(list => new Set(list)) });
        const define = (events: EventsExtension) => {
            events.registerEvent('c', {
                inputSchema: tags,
                payloadSchema: P,
                check: (_ctx, args) => {
                    checked.push(args.tags);
                    return { events: [], cursor: 'c0' };
                }
            });
            return events.registerEvent('e', {
                emitOnly: true,
                inputSchema: tags,
                payloadSchema: z.object({ tag: z.string() }),
                match: (_ctx, event, args) => args.tags.has(event.data.tag),
                onUnsubscribe: (_ctx, args) => void unsubscribed.push(args.tags)
            });
        };
        define(a.events);
        const handle = define(b.events);
        const { id } = subscribed(await client(a.events).subscribe({ arguments: { tags: ['red'] } }));
        expect((await store.get(id))?.arguments).toEqual({ tags: ['red'] });

        // B, which does not watch the subscription, reads its record and matches with the Set.
        await handle.emit({ eventId: 'evt_red', data: { tag: 'red' } });
        await handle.emit({ eventId: 'evt_blue', data: { tag: 'blue' } });
        await b.post.until(1);
        await settle();
        expect(b.post.deliveries().map(request => bodyOf(request).eventId)).toEqual(['evt_red']);

        // A check type gets the Set at its first check and at the next, whose record comes from the store.
        subscribed(await client(a.events).subscribe({ name: 'c', arguments: { tags: ['red'] } }));
        await vi.advanceTimersByTimeAsync(5000);
        expect(checked).toEqual([new Set(['red']), new Set(['red'])]);

        resultOf(await client(b.events).unsubscribe({ arguments: { tags: ['red'] } }));
        expect(unsubscribed).toEqual([new Set(['red'])]);
    });

    it('expires a record lazily where no timer watches it, running onUnsubscribe once (F3b)', async () => {
        const store = new InMemoryWebhookSubscriptionStore();
        const a = replica({ webhookStore: store });
        const b = replica({ webhookStore: store });
        const onSubscribeA = vi.fn();
        const onA = vi.fn();
        const onB = vi.fn();
        a.events.registerEvent('e', { emitOnly: true, payloadSchema: P, onSubscribe: onSubscribeA, onUnsubscribe: onA });
        const handle = b.events.registerEvent('e', { emitOnly: true, payloadSchema: P, onUnsubscribe: onB });
        const first = subscribed(await client(a.events).subscribe({ arguments: { k: 1 }, ttlMs: 60_000 }));
        const second = subscribed(await client(a.events).subscribe({ arguments: { k: 2 }, ttlMs: 60_000 }));
        // A restarts and loses its timers; the records stay in the store past their grant.
        a.hook.restart();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(await stored(store)).toHaveLength(2);

        // Read by a subscribe: the expired record ends, then a fresh one starts.
        subscribed(await client(a.events).subscribe({ arguments: { k: 1 }, ttlMs: 60_000 }));
        expect(onA).toHaveBeenCalledOnce();
        expect(onA.mock.calls[0]![0]).toMatchObject({ subscriptionId: first.id });
        expect(onSubscribeA).toHaveBeenCalledTimes(3);

        // Read by an emit's fan-out on another replica.
        await handle.emit({ data: { n: 1 } });
        await b.post.until(1);
        await settle();
        expect(onB).toHaveBeenCalledOnce();
        const [ctx] = onB.mock.calls[0]! as [EventContext];
        expect(ctx).toMatchObject({ subscriptionId: second.id, mode: 'webhook' });
        expect(ctx.signal.aborted).toBe(true);
        expect((await stored(store)).map(record => record.id)).toEqual([first.id]);

        await handle.emit({ data: { n: 2 } });
        await b.post.until(2);
        await settle();
        expect(onB).toHaveBeenCalledOnce();
        expect(b.post.requests.map(request => request.headers['X-MCP-Subscription-Id'])).toEqual([first.id, first.id]);
    });
});

describe('fan-out', () => {
    it('applies match and transform under each subscription', async () => {
        const seen: EventContext[] = [];
        const { events, post } = replica();
        const handle = events.registerEvent('e', {
            emitOnly: true,
            inputSchema: z.object({ min: z.number().optional() }),
            payloadSchema: P,
            match: (ctx, event, args) => {
                seen.push(ctx);
                return event.data.n >= (args.min ?? 0);
            },
            transform: (_ctx, event) => ({ ...event, data: { n: event.data.n * 10 } })
        });
        const alice = client(events);
        const low = subscribed(await alice.subscribe({ arguments: {} }));
        const high = subscribed(await alice.subscribe({ arguments: { min: 5 } }));
        await handle.emit({ eventId: 'small', data: { n: 1 } });
        await post.until(2);
        await settle();
        expect(seen.map(ctx => [ctx.subscriptionId, ctx.principal, ctx.mode])).toEqual([
            [low.id, 'u1', 'webhook'],
            [high.id, 'u1', 'webhook']
        ]);

        await handle.emit({ eventId: 'large', data: { n: 5 } });
        await post.until(4);
        await settle();
        expect(seen).toHaveLength(4);
        // The two subscriptions' POSTs of `large` reach the sender as their signatures finish, in either order, so the rows are grouped by subscription.
        const subscriptions = [low.id, high.id];
        expect(
            post
                .deliveries()
                .map(request => [request.headers['X-MCP-Subscription-Id'], bodyOf(request).eventId, bodyOf(request).data])
                .sort(([a], [b]) => subscriptions.indexOf(a as string) - subscriptions.indexOf(b as string))
        ).toEqual([
            [low.id, 'small', { n: 10 }],
            [low.id, 'large', { n: 50 }],
            [high.id, 'large', { n: 50 }]
        ]);
    });

    it('lists again after a store read fails mid-fan-out, delivering to every subscription once', async () => {
        const store = new FlakyStore();
        const onerror = vi.fn();
        const { events, post } = replica({ webhookStore: store, onerror });
        const handle = events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        const alice = client(events);
        const ids: string[] = [];
        for (const k of [1, 2, 3]) ids.push(subscribed(await alice.subscribe({ arguments: { k } })).id);

        // The fan-out's first listing fails after handing one subscription to the engine.
        store.fail(1, 1);
        store.listings = 0;
        await handle.emit({ eventId: 'evt_1', data: { n: 1 } });
        await vi.advanceTimersByTimeAsync(100);
        await post.until(4);
        await settle();
        expect(store.listings).toBe(2);
        expect(post.deliveries().map(request => request.headers['X-MCP-Subscription-Id'])).toHaveLength(3);
        expect(new Set(post.deliveries().map(request => request.headers['X-MCP-Subscription-Id']))).toEqual(new Set(ids));
        expect(onerror).not.toHaveBeenCalled();
    });

    it('reports a fan-out whose store listing fails three times, and runs the next emit', async () => {
        const store = new FlakyStore();
        const onerror = vi.fn();
        const { events, post } = replica({ webhookStore: store, onerror });
        const handle = events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        subscribed(await client(events).subscribe());

        store.fail(3, 0);
        store.listings = 0;
        await handle.emit({ eventId: 'lost', data: { n: 1 } });
        await vi.advanceTimersByTimeAsync(299);
        expect(onerror).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(store.listings).toBe(3);
        expect(onerror).toHaveBeenCalledOnce();
        expect(onerror).toHaveBeenCalledWith(expect.objectContaining({ message: 'store unavailable' }));

        await handle.emit({ eventId: 'next', data: { n: 2 } });
        await post.until(2);
        // The lost pass marked the type, so a gap POST follows `next` once its own signature finishes: wait for it rather than for one turn.
        await events.settled();
        expect(post.deliveries().map(request => bodyOf(request).eventId ?? bodyOf(request).type)).toEqual(['next', 'gap']);
    });

    it('gives every subscription the next listing reaches a gap for the emits a listing that failed three times lost', async () => {
        const store = new FlakyStore();
        const onerror = vi.fn();
        let refuseNext = true;
        // The first POST of `next` fails, so a refresh comes while it waits for its retry.
        const respond: Respond = request => {
            if (isVerification(request)) return echo()(request);
            if (bodyOf(request).eventId !== 'next' || !refuseNext) return { status: 200, body: '' };
            refuseNext = false;
            return { status: 503, body: '' };
        };
        const { events, post } = replica({ webhookStore: store, onerror, respond });
        const handle = events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        const alice = client(events);
        const { cursor: start } = subscribed(await alice.subscribe());

        store.fail(3, 0);
        await handle.emit({ eventId: 'lost', data: { n: 1 } });
        await vi.advanceTimersByTimeAsync(300);
        expect(onerror).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: 'store unavailable' }));

        await handle.emit({ eventId: 'next', data: { n: 2 } });
        await post.until(2);
        await settle();
        expect(subscribed(await alice.subscribe({ cursor: start }))).toMatchObject({ cursor: start, truncated: true });

        // Once `next` is acknowledged, a gap envelope at the watermark past it tells the subscriber.
        await vi.advanceTimersByTimeAsync(5000);
        await post.until(4);
        await settle();
        const sent = post.deliveries().map(request => bodyOf(request));
        expect(sent.map(body => body.eventId ?? body.type)).toEqual(['next', 'next', 'gap']);
        const after = subscribed(await alice.subscribe({ cursor: start }));
        expect(after.truncated).toBe(false);
        expect(after.cursor).not.toBe(start);
        expect(sent[2]).toEqual({ type: 'gap', cursor: after.cursor });
    });

    it('lists the store once for the emits that queue while a listing runs, and delivers each to every subscription', async () => {
        const store = new GatedStore();
        const listings = vi.spyOn(store, 'listByName');
        const { events, post } = replica({ webhookStore: store });
        const handle = events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        const alice = client(events);
        const ids: string[] = [];
        for (const k of [1, 2]) ids.push(subscribed(await alice.subscribe({ arguments: { k } })).id);
        listings.mockClear();

        const gate = store.hold('listByName');
        await handle.emit({ eventId: 'evt_1', data: { n: 1 } });
        await gate.reached;
        for (let n = 2; n <= 20; n++) await handle.emit({ eventId: `evt_${n}`, data: { n } });
        gate.release();
        await post.until(41);
        await settle();
        expect(listings).toHaveBeenCalledTimes(2);
        for (const id of ids) {
            const sent = post.deliveries().filter(request => request.headers['X-MCP-Subscription-Id'] === id);
            expect(sent.map(request => bodyOf(request).eventId).sort()).toEqual(
                Array.from({ length: 20 }, (_, n) => `evt_${n + 1}`).sort()
            );
        }
        // Every event settled at its own position: the watermark is the buffer head.
        const { cursor: head } = resultOf(await alice.rpc('events/poll', { name: 'e', cursor: null })) as PollEventsResult;
        expect(subscribed(await alice.subscribe({ arguments: { k: 1 } })).cursor).toBe(head);
    });

    it('drops the oldest past 10 000 emits waiting for one listing, reports them at most once a minute, and gives each subscription that listing reaches one gap', async () => {
        const store = new GatedStore();
        const onerror = vi.fn();
        const { events, post } = replica({ webhookStore: store, onerror });
        const handle = events.registerEvent('e', {
            emitOnly: true,
            payloadSchema: P,
            match: (_ctx, event) => event.data.n > 10_000
        });
        const alice = client(events);
        const ids: string[] = [];
        for (const k of [1, 2]) ids.push(subscribed(await alice.subscribe({ arguments: { k } })).id);

        const gate = store.hold('listByName');
        await handle.emit({ eventId: 'evt_1', data: { n: 1 } });
        await gate.reached;
        for (let n = 2; n <= 10_003; n++) await handle.emit({ eventId: `evt_${n}`, data: { n } });
        const reports = () => onerror.mock.calls.map(([error]) => (error as Error).message);
        expect(reports()).toEqual(["webhook fan-out of 'e': dropped event evt_2, past the 10000 emits waiting for one store listing"]);

        gate.release();
        // The verification, evt_10001 to evt_10003 to each subscription, and one gap envelope each after an acknowledged event.
        await post.until(1 + 6 + 2);
        await settle();
        const gaps = post.deliveries().filter(request => bodyOf(request).type === 'gap');
        expect(gaps.map(request => request.headers['X-MCP-Subscription-Id']).sort()).toEqual([...ids].sort());
        expect(post.deliveries().filter(request => bodyOf(request).type === undefined)).toHaveLength(6);

        await vi.advanceTimersByTimeAsync(60_000);
        expect(reports()).toEqual([
            "webhook fan-out of 'e': dropped event evt_2, past the 10000 emits waiting for one store listing",
            "webhook fan-out of 'e': dropped 1 more event since the last report, the latest evt_3"
        ]);
    });

    it("moves the watermark past the events at the end of a create's replay that match skips, once the replay is delivered", async () => {
        const { events, post } = replica();
        const handle = events.registerEvent('e', {
            emitOnly: true,
            inputSchema: z.object({ k: z.number() }),
            payloadSchema: P,
            match: (_ctx, event, args) => event.data.n === args.k
        });
        const alice = client(events);
        const head = async () =>
            (resultOf(await alice.rpc('events/poll', { name: 'e', arguments: { k: 0 }, cursor: null })) as PollEventsResult).cursor;
        const start = await head();
        for (let n = 1; n <= 3; n++) await handle.emit({ eventId: `evt_${n}`, data: { n } });

        // The replay from `start` delivers evt_1, and match skips evt_2 and evt_3 at its end.
        const created = subscribed(await alice.subscribe({ arguments: { k: 1 }, cursor: start }));
        await post.until(2);
        await settle();
        expect(post.deliveries().map(request => bodyOf(request).eventId)).toEqual(['evt_1']);
        expect(subscribed(await alice.subscribe({ arguments: { k: 1 }, cursor: created.cursor }))).toMatchObject({
            cursor: await head(),
            truncated: false
        });
    });

    it('moves the refresh cursor past the emits match skips, so a create from it later reads no gap', async () => {
        const { events, post } = replica({ emitBuffer: { maxEvents: 2 } });
        const handle = events.registerEvent('e', {
            emitOnly: true,
            inputSchema: z.object({ k: z.number() }),
            payloadSchema: P,
            match: (_ctx, event, args) => event.data.n === args.k
        });
        const alice = client(events);
        const created = subscribed(await alice.subscribe({ arguments: { k: 0 } }));
        for (let n = 1; n <= 3; n++) await handle.emit({ eventId: `evt_${n}`, data: { n } });
        await settle();
        expect(post.deliveries()).toEqual([]);
        const { cursor: head } = resultOf(
            await alice.rpc('events/poll', { name: 'e', arguments: { k: 0 }, cursor: null })
        ) as PollEventsResult;
        expect(head).not.toBe(created.cursor);

        const refreshed = subscribed(await alice.subscribe({ arguments: { k: 0 }, cursor: created.cursor }));
        expect(refreshed).toMatchObject({ id: created.id, cursor: head, truncated: false });
        // The buffer holds evt_2 and evt_3 only: a create from the refreshed cursor reads no gap, one from the first cursor does.
        await alice.unsubscribe({ arguments: { k: 0 } });
        expect(subscribed(await alice.subscribe({ arguments: { k: 0 }, cursor: refreshed.cursor }))).toMatchObject({
            cursor: head,
            truncated: false
        });
        expect(subscribed(await alice.subscribe({ arguments: { k: 1 }, cursor: created.cursor }))).toMatchObject({ truncated: true });
    });

    it('drops and reports an event JSON cannot carry, and delivers the events after it', async () => {
        const onerror = vi.fn();
        const { events, post } = replica({ onerror });
        const handle = events.registerEvent('e', {
            emitOnly: true,
            payloadSchema: P,
            transform: (_ctx, event) => (event.eventId === 'shaped' ? { ...event, _meta: { big: 2n } } : event)
        });
        subscribed(await client(events).subscribe());
        await handle.emit({ eventId: 'meta', data: { n: 1 }, _meta: { big: 1n } });
        await handle.emit({ eventId: 'shaped', data: { n: 2 } });
        await handle.emit({ eventId: 'after', data: { n: 3 } });
        await post.until(2);
        await settle();
        expect(post.deliveries().map(request => bodyOf(request).eventId)).toEqual(['after']);
        expect(onerror.mock.calls.map(([error]) => (error as Error).message)).toEqual([
            expect.stringMatching(/^event 'e': dropped an event that cannot be serialised to JSON: /),
            expect.stringMatching(/^event 'e': dropped an event that cannot be serialised to JSON: /)
        ]);
    });

    it('does no fan-out work for an event type that offers no webhook delivery', async () => {
        const store = new InMemoryWebhookSubscriptionStore();
        const listings = vi.spyOn(store, 'listByName');
        const reads = vi.spyOn(store, 'get');
        const { events } = replica({ webhookStore: store });
        const handle = events.registerEvent('e', { emitOnly: true, payloadSchema: P, delivery: { webhook: false } });
        await handle.emit({ data: { n: 1 } });
        await handle.emit({ data: { n: 2 } });
        await settle();
        expect(listings).not.toHaveBeenCalled();
        expect(reads).not.toHaveBeenCalled();
    });

    it('reports and skips a stored record whose arguments no longer parse, for emit delivery and onUnsubscribe', async () => {
        const store = new InMemoryWebhookSubscriptionStore();
        const onerror = vi.fn();
        const onUnsubscribe = vi.fn();
        const { events, post } = replica({ webhookStore: store, onerror });
        const handle = events.registerEvent('e', {
            emitOnly: true,
            inputSchema: z.object({ a: z.number() }),
            payloadSchema: P,
            onUnsubscribe
        });
        const { id } = subscribed(await client(events).subscribe({ arguments: { a: 1 } }));
        const now = Date.now();
        await store.put({
            id: 'sub_stale',
            principal: 'u1',
            name: 'e',
            arguments: { a: 'one' },
            url: HOOK,
            secret: SECRET,
            expiresAt: now + 600_000,
            createdAt: now
        });
        const skipped = () =>
            onerror.mock.calls
                .map(([error]) => (error as Error).message)
                .filter(message => message.startsWith('webhook subscription sub_stale: skipped, its stored arguments do not parse'));

        await handle.emit({ eventId: 'evt_1', data: { n: 1 } });
        await post.until(2);
        await settle();
        expect(post.deliveries().map(request => request.headers['X-MCP-Subscription-Id'])).toEqual([id]);
        expect(skipped()).toHaveLength(1);

        await handle.terminate(revoked());
        expect(onUnsubscribe.mock.calls.map(([ctx, args]) => [(ctx as EventContext).subscriptionId, args])).toEqual([[id, { a: 1 }]]);
        expect(skipped()).toHaveLength(2);
    });

    it('drops a transform output that fails payloadSchema and reports it', async () => {
        const onerror = vi.fn();
        const { events, post } = replica({ onerror });
        const handle = events.registerEvent('e', {
            emitOnly: true,
            payloadSchema: P,
            transform: (_ctx, event) => (event.eventId === 'bad' ? { ...event, data: { n: 'x' } as unknown as { n: number } } : event)
        });
        subscribed(await client(events).subscribe());
        await handle.emit({ eventId: 'bad', data: { n: 1 } });
        await handle.emit({ eventId: 'good', data: { n: 2 } });
        await post.until(2);
        await settle();
        expect(post.deliveries().map(request => bodyOf(request).eventId)).toEqual(['good']);
        expect(onerror).toHaveBeenCalledWith(
            expect.objectContaining({ message: expect.stringMatching(/transform output does not match/) })
        );
    });
});

describe('check-kind webhook subscriptions', () => {
    it('runs a check loop for a check-kind webhook subscription and stops it on expiry', async () => {
        const check = vi
            .fn<Check>()
            .mockReturnValueOnce({ events: [], cursor: 'c0' })
            .mockReturnValueOnce({ events: [{ eventId: 'evt_1', data: { n: 1 } }], cursor: 'c1' })
            .mockReturnValue({ events: [], cursor: 'c1' });
        const { events, post, hook } = replica();
        events.registerEvent('t', { payloadSchema: P, check });
        const reply = subscribed(await client(events).subscribe({ name: 't', ttlMs: 60_000 }));
        expect(reply).toMatchObject({ cursor: 'c0', truncated: false });
        expect(check).toHaveBeenCalledOnce();
        const [ctx, , cursor] = check.mock.calls[0]!;
        expect(ctx).toMatchObject({ name: 't', subscriptionId: reply.id, principal: 'u1', mode: 'webhook' });
        expect(cursor).toBeNull();

        await vi.advanceTimersByTimeAsync(4999);
        expect(check).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(1);
        expect(check.mock.calls[1]![2]).toBe('c0');
        await post.until(2);
        await settle();
        expect(bodyOf(post.requests[1]!)).toMatchObject({ eventId: 'evt_1', name: 't', data: { n: 1 }, cursor: 'c1' });
        await vi.advanceTimersByTimeAsync(5000);
        expect(check.mock.calls[2]![2]).toBe('c1');

        // The grant passes without a refresh: the loop stops.
        await vi.advanceTimersByTimeAsync(50_000);
        const calls = check.mock.calls.length;
        expect(hook.state().webhookExpiryTimers).toBe(0);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(check).toHaveBeenCalledTimes(calls);
        expect(post.requests).toHaveLength(2);
    });

    it('delivers the batch of a check run that outlasts the rest of the old grant while the client refreshes', async () => {
        let release!: () => void;
        const slow = new Promise<void>(resolve => (release = resolve));
        const check = vi.fn(async (_ctx: CheckContext, _args: unknown, cursor: string | null): Promise<EventResult<{ n: number }>> => {
            if (cursor === null) return { events: [], cursor: 'c0' };
            if (cursor !== 'c0') return { events: [], cursor };
            await slow;
            return { events: [{ eventId: 'slow', data: { n: 1 } }], cursor: 'c1' };
        });
        const { events, post, hook } = replica({ webhookTtlMs: 60_000 });
        events.registerEvent('t', { payloadSchema: P, check });
        const alice = client(events);
        const first = subscribed(await alice.subscribe({ name: 't' }));
        // The loop's run from c0 starts at 5 s with the record of the first grant, and waits on its upstream.
        await vi.advanceTimersByTimeAsync(5000);
        expect(check).toHaveBeenCalledTimes(2);
        // The client refreshes at ¾ of the grant; the run returns after the first grant has passed.
        await vi.advanceTimersByTimeAsync(40_000);
        subscribed(await alice.subscribe({ name: 't', cursor: first.cursor }));
        await vi.advanceTimersByTimeAsync(16_000);
        release();
        await post.until(2);
        await settle();
        expect(post.deliveries().map(request => bodyOf(request).eventId)).toEqual(['slow']);
        expect(hook.state()).toMatchObject({ webhookSubscriptions: 1, webhookExpiryTimers: 1 });
    });

    it('parses the next check of a watched subscription with the payloadSchema of an update()', async () => {
        const labelled = { eventId: 'evt_1', data: { n: 1, label: '#1' } as { n: number } };
        const check = vi
            .fn<Check>()
            .mockReturnValueOnce({ events: [], cursor: 'c0' })
            .mockReturnValueOnce({ events: [labelled], cursor: 'c1' })
            .mockReturnValueOnce({ events: [{ ...labelled, eventId: 'evt_2' }], cursor: 'c2' })
            .mockReturnValue({ events: [], cursor: 'c2' });
        const { events, post } = replica();
        const handle = events.registerEvent('t', { payloadSchema: P, check });
        subscribed(await client(events).subscribe({ name: 't' }));
        await vi.advanceTimersByTimeAsync(5000);
        await post.until(2);
        await settle();
        expect(bodyOf(post.requests[1]!)).toMatchObject({ eventId: 'evt_1' });
        // The registered schema strips the unknown `label`.
        expect(bodyOf(post.requests[1]!)['data']).toEqual({ n: 1 });

        handle.update({ payloadSchema: z.object({ n: z.number(), label: z.string().optional() }) });
        await vi.advanceTimersByTimeAsync(5000);
        await post.until(3);
        expect(bodyOf(post.requests[2]!)['data']).toEqual({ n: 1, label: '#1' });
    });

    it('drops a check event without an eventId and reports it', async () => {
        const onerror = vi.fn();
        // As plain JavaScript returns it, past the type that requires eventId.
        const unidentified = { data: { n: 1 } } as { eventId: string; data: { n: number } };
        const check = vi.fn<Check>(() => ({ events: [unidentified, { eventId: 'kept', data: { n: 2 } }], cursor: 'c1' }));
        const { events, post } = replica({ onerror });
        events.registerEvent('t', { payloadSchema: P, check });
        subscribed(await client(events).subscribe({ name: 't', cursor: 'c0' }));
        await post.until(2);
        await settle();
        expect(post.deliveries().map(request => bodyOf(request).eventId)).toEqual(['kept']);
        expect(onerror).toHaveBeenCalledOnce();
        expect(onerror).toHaveBeenCalledWith(
            expect.objectContaining({ message: "event 't': dropped an event from check without an eventId" })
        );
    });

    it('replays from a cursor on create, and sends a gap envelope for a gap between refreshes', async () => {
        const check = vi.fn<Check>((_ctx, _args, cursor) => {
            if (cursor === 'c0') return { events: [{ eventId: 'evt_1', data: { n: 1 } }], cursor: 'c1' };
            if (cursor === 'c1' || cursor === 'old') return { events: [], cursor: 'c5', truncated: true };
            return { events: [], cursor: 'c5' };
        });
        const { events, post } = replica();
        events.registerEvent('t', { payloadSchema: P, check });
        const alice = client(events);
        const replayed = subscribed(await alice.subscribe({ name: 't', arguments: { k: 1 }, cursor: 'c0', maxAgeMs: 300_000 }));
        expect(replayed).toMatchObject({ cursor: 'c0', truncated: false });
        expect(check.mock.calls[0]![0]).toMatchObject({ maxAgeMs: 300_000 });
        await post.until(2);
        await settle();
        expect(bodyOf(post.requests[1]!)).toMatchObject({ eventId: 'evt_1', cursor: 'c1' });

        await vi.advanceTimersByTimeAsync(5000);
        await post.until(3);
        const gap = post.requests[2]!;
        expect(check.mock.calls[1]![0]).toMatchObject({ maxAgeMs: 305_000 });
        expect(bodyOf(gap)).toEqual({ type: 'gap', cursor: 'c5' });
        expect(gap.headers).toMatchObject({
            'webhook-id': expect.stringMatching(/^msg_gap_[\w-]+$/),
            'X-MCP-Subscription-Id': replayed.id
        });
        expect(await verifies(gap, SECRET)).toBe(true);

        const gapped = subscribed(await alice.subscribe({ name: 't', arguments: { k: 2 }, cursor: 'old' }));
        expect(gapped).toMatchObject({ cursor: 'c5', truncated: true });
    });

    it('applies the maxAgeMs floor of the request that started a check loop to its later runs, on a create and on a refresh that starts it on another replica', async () => {
        const old = new Date(Date.now() - 600_000).toISOString();
        // The replay pages through the upstream, and its second page holds an event older than the floor.
        const pages: Check = (_ctx, _args, cursor) => {
            if (cursor === 'c0') return { events: [{ eventId: 'evt_1', data: { n: 1 } }], cursor: 'c1', hasMore: true };
            if (cursor === 'c1') {
                return {
                    events: [
                        { eventId: 'old', timestamp: old, data: { n: 2 } },
                        { eventId: 'evt_3', data: { n: 3 } }
                    ],
                    cursor: 'c3'
                };
            }
            return { events: [], cursor: 'c3' };
        };
        const store = new InMemoryWebhookSubscriptionStore();
        const a = replica({ webhookStore: store });
        const b = replica({ webhookStore: store });
        const checkA = vi.fn<Check>(pages);
        const checkB = vi.fn<Check>(pages);
        a.events.registerEvent('t', { payloadSchema: P, check: checkA });
        b.events.registerEvent('t', { payloadSchema: P, check: checkB });
        subscribed(await client(a.events).subscribe({ name: 't', cursor: 'c0', maxAgeMs: 300_000 }));
        // The verification and evt_1, then their answers: A's second page runs at the subscribe's moment.
        await a.post.until(2);
        await settle();
        await vi.advanceTimersByTimeAsync(1000);
        // A client whose subscribe() put the floor at the same moment refreshes on B a second later, from c1.
        subscribed(await client(b.events).subscribe({ name: 't', cursor: 'c1', maxAgeMs: 301_000 }));
        await vi.advanceTimersByTimeAsync(5000);
        await a.post.until(4);
        await b.post.until(2);
        await settle();

        // A's first page left more waiting, so its second run followed as soon as evt_1 was delivered.
        expect(checkA.mock.calls.slice(0, 2).map(([ctx, , cursor]) => [cursor, ctx.maxAgeMs])).toEqual([
            ['c0', 300_000],
            ['c1', 300_000]
        ]);
        // B's loop reads from the refresh's cursor at once, and again an interval later.
        expect(checkB.mock.calls.map(([ctx, , cursor]) => [cursor, ctx.maxAgeMs])).toEqual([
            ['c1', 301_000],
            ['c3', 306_000]
        ]);
        // Neither replica delivers `old`; each tells of the skip with a gap at the watermark past evt_3.
        const eventIds = (post: typeof a.post) => post.deliveries().flatMap(request => bodyOf(request).eventId ?? []);
        const gaps = (post: typeof a.post) =>
            post
                .deliveries()
                .filter(request => bodyOf(request).type === 'gap')
                .map(request => bodyOf(request));
        expect(eventIds(a.post).sort()).toEqual(['evt_1', 'evt_3']);
        expect(eventIds(b.post)).toEqual(['evt_3']);
        expect(gaps(a.post)).toEqual([{ type: 'gap', cursor: 'c3' }]);
        expect(gaps(b.post)).toEqual([{ type: 'gap', cursor: 'c3' }]);
    });

    it('tells of a maxAgeMs catch-up over many pages of old events once, in the subscribe answer, and of a later, separate gap by one envelope', async () => {
        vi.useRealTimers();
        const old = new Date(Date.now() - 7 * 86_400_000).toISOString();
        const upstream = [
            ...Array.from({ length: 1000 }, (_, n) => ({ eventId: `old${n}`, timestamp: old, data: { n } })),
            { eventId: 'fresh', data: { n: 1000 } }
        ];
        let lose = false;
        const check: Check = (ctx, _args, cursor) => {
            if (lose) {
                lose = false;
                return { events: [], cursor: String(upstream.length), truncated: true };
            }
            const from = cursor === null ? upstream.length : Number(cursor);
            const to = Math.min(upstream.length, from + (ctx.maxEvents ?? upstream.length));
            return { events: upstream.slice(from, to), cursor: String(to), hasMore: to < upstream.length };
        };
        const { events, post } = replica({ checkIntervalMs: 100 });
        events.registerEvent('t', { payloadSchema: P, check });
        const answer = subscribed(await client(events).subscribe({ name: 't', cursor: '0', maxAgeMs: 300_000 }));
        expect(answer.truncated).toBe(true);
        const bodies = () => post.deliveries().map(request => bodyOf(request));
        await vi.waitFor(() => expect(bodies().map(body => body.eventId)).toContain('fresh'), { timeout: 5000 });
        expect(bodies().filter(body => body.type === 'gap')).toEqual([]);

        lose = true;
        await vi.waitFor(() => expect(bodies().filter(body => body.type === 'gap')).toHaveLength(1), { timeout: 5000 });
        await new Promise(resolve => setTimeout(resolve, 300));
        expect(bodies().filter(body => body.type === 'gap')).toEqual([{ type: 'gap', cursor: '1001' }]);
    });

    it('pages a check backlog larger than the engine holds through to the receiver, 100 at a time, with no gap', async () => {
        // Real timers: each page follows the delivery of the last, which signing paces off any fake clock.
        vi.useRealTimers();
        const upstream = Array.from({ length: 10_500 }, (_, n) => ({ eventId: `u${n}`, data: { n } }));
        const check = vi.fn<Check>((ctx, _args, cursor) => {
            const from = cursor === null ? upstream.length : Number(cursor);
            const to = Math.min(upstream.length, from + (ctx.maxEvents ?? upstream.length));
            return { events: upstream.slice(from, to), cursor: String(to), hasMore: to < upstream.length };
        });
        const onerror = vi.fn();
        const { events, post } = replica({ onerror });
        events.registerEvent('t', { payloadSchema: P, check });
        subscribed(await client(events).subscribe({ name: 't', cursor: '0' }));
        // The verification, then every event.
        await post.until(10_501);

        const delivered = post.deliveries().map(request => bodyOf(request));
        expect(delivered.filter(body => body.type !== undefined)).toEqual([]);
        expect(new Set(delivered.map(body => body.eventId)).size).toBe(10_500);
        // 105 pages, each read once the last was delivered (and, on a slow machine, the interval run after the last page).
        expect(check.mock.calls.slice(0, 105).map(([ctx, , cursor]) => [cursor, ctx.maxEvents])).toEqual(
            Array.from({ length: 105 }, (_, page) => [String(page * 100), 100])
        );
        expect(onerror).not.toHaveBeenCalled();
    }, 60_000);

    it('sends the gap envelope of a truncated check at the watermark, behind an event still unacknowledged, once no POST is in flight', async () => {
        // `a` fails, so it stays unacknowledged until its retry 5 s later, outside this test's 2 s.
        const respond: Respond = request => {
            if (isVerification(request)) return echo()(request);
            return bodyOf(request).eventId === 'a' ? { status: 503, body: '' } : { status: 200, body: '' };
        };
        const check = vi
            .fn<Check>()
            .mockReturnValueOnce({ events: [], cursor: 'c0' })
            .mockReturnValueOnce({ events: [{ eventId: 'a', data: { n: 1 } }], cursor: 'c1' })
            .mockReturnValueOnce({ events: [{ eventId: 'b', data: { n: 2 } }], cursor: 'c9', truncated: true })
            .mockReturnValue({ events: [], cursor: 'c9' });
        const { events, post } = replica({ respond, checkIntervalMs: 1000 });
        events.registerEvent('t', { payloadSchema: P, check });
        subscribed(await client(events).subscribe({ name: 't' }));
        await vi.advanceTimersByTimeAsync(2000);
        // The verification, `a` and `b`, then the gap once neither is in flight.
        await post.until(4);
        await settle();

        const sent = post.deliveries().map(request => bodyOf(request));
        expect(sent.at(-1)).toEqual({ type: 'gap', cursor: 'c0' });
        expect(
            sent
                .slice(0, -1)
                .map(body => body.eventId)
                .sort()
        ).toEqual(['a', 'b']);
    });

    it('keeps the gap of a truncated check page marked while every attempt of its envelope fails: refreshes answer truncated, and the envelope goes again once the receiver recovers', async () => {
        let healthy = false;
        const respond: Respond = request => {
            if (isVerification(request)) return echo()(request);
            return healthy ? { status: 200, body: '' } : { status: 503, body: '' };
        };
        const check = vi.fn<Check>((_ctx, _args, cursor) => {
            if (cursor === null) return { events: [], cursor: 'c0' };
            if (cursor === 'c0') return { events: [], cursor: 'c5', truncated: true };
            if (cursor === 'c5' && healthy) return { events: [{ eventId: 'evt_9', data: { n: 9 } }], cursor: 'c9' };
            return { events: [], cursor };
        });
        const { events, post } = replica({ respond });
        events.registerEvent('t', { payloadSchema: P, check });
        const alice = client(events);
        expect(subscribed(await alice.subscribe({ name: 't' })).cursor).toBe('c0');
        const gaps = () => post.deliveries().filter(request => bodyOf(request).type === 'gap');

        // The run from c0 finds the upstream lost history, and all five attempts of its gap envelope fail.
        await vi.advanceTimersByTimeAsync(5000);
        await post.until(2);
        for (const [index, delay] of [5000, 30_000, 120_000, 300_000].entries()) {
            await settle();
            await vi.advanceTimersByTimeAsync(delay);
            await post.until(index + 3);
        }
        await settle();
        expect(gaps().map(request => bodyOf(request))).toEqual(Array.from({ length: 5 }, () => ({ type: 'gap', cursor: 'c5' })));
        expect(subscribed(await alice.subscribe({ name: 't', cursor: 'c0' }))).toMatchObject({ cursor: 'c5', truncated: true });

        // Once the receiver recovers, the next event is acknowledged, and then the gap envelope, at the watermark past it.
        healthy = true;
        await vi.advanceTimersByTimeAsync(5000);
        await post.until(8);
        await settle();
        expect(
            post
                .deliveries()
                .slice(5)
                .map(request => bodyOf(request))
        ).toEqual([expect.objectContaining({ eventId: 'evt_9', cursor: 'c9' }), { type: 'gap', cursor: 'c9' }]);
        expect(subscribed(await alice.subscribe({ name: 't', cursor: 'c9' }))).toMatchObject({ cursor: 'c9', truncated: false });
    });

    it('keeps the watermark behind the unsettled events of a truncated batch', async () => {
        let healthy = false;
        const respond: Respond = request => {
            if (isVerification(request)) return echo()(request);
            return healthy || bodyOf(request).eventId === 'a' ? { status: 200, body: '' } : { status: 503, body: '' };
        };
        const check = vi.fn<Check>((_ctx, _args, cursor) => {
            if (cursor !== 'old') return { events: [], cursor: 'c9' };
            const page = ['a', 'b', 'c'].map((eventId, n) => ({ eventId, data: { n } }));
            return { events: page, cursor: 'c9', truncated: true };
        });
        const { events, post } = replica({ checkIntervalMs: 100_000, respond });
        events.registerEvent('t', { payloadSchema: P, check });
        const alice = client(events);
        expect(subscribed(await alice.subscribe({ name: 't', cursor: 'old' }))).toMatchObject({ cursor: 'old', truncated: true });
        await post.until(4);
        await settle();
        const bodies = post.deliveries().map(request => bodyOf(request));
        expect(bodies.map(body => [body.eventId, body.cursor]).sort()).toEqual([
            ['a', 'old'],
            ['b', 'old'],
            ['c', 'old']
        ]);

        // `a` is acknowledged; `b` and `c` wait for their retry, so the watermark stays before them.
        expect(subscribed(await alice.subscribe({ name: 't' })).cursor).toBe('old');
        healthy = true;
        await vi.advanceTimersByTimeAsync(5000);
        await post.until(6);
        await settle();
        expect(subscribed(await alice.subscribe({ name: 't' })).cursor).toBe('c9');
    });

    it('answers truncated: false and sends no gap envelope for a cursor: null result (SEP-3415 §Cursor Lifecycle)', async () => {
        const check = vi.fn<Check>(() => ({ events: [], cursor: null, truncated: true }));
        const { events, post } = replica();
        events.registerEvent('t', { payloadSchema: P, check });
        const reply = subscribed(await client(events).subscribe({ name: 't', cursor: 'c0' }));
        expect(reply).toMatchObject({ cursor: null, truncated: false });
        await vi.advanceTimersByTimeAsync(10_000);
        await settle();
        expect(check).toHaveBeenCalledTimes(3);
        expect(post.deliveries()).toEqual([]);
    });

    it('advances the refresh cursor over quiet check batches, never past an unacknowledged event', async () => {
        let acknowledge!: (outcome: WebhookSendOutcome) => void;
        const respond: Respond = request =>
            isVerification(request) ? echo()(request) : new Promise<WebhookSendOutcome>(resolve => (acknowledge = resolve));
        const check = vi
            .fn<Check>()
            .mockReturnValueOnce({ events: [], cursor: 'c0' })
            .mockReturnValueOnce({ events: [], cursor: 'c1' })
            .mockReturnValueOnce({ events: [{ eventId: 'evt_2', data: { n: 2 } }], cursor: 'c2' })
            .mockReturnValueOnce({ events: [], cursor: 'c3' })
            .mockReturnValue({ events: [], cursor: 'c4' });
        const { events, post } = replica({ checkIntervalMs: 30_000, respond });
        events.registerEvent('t', { payloadSchema: P, check });
        const alice = client(events);
        const refreshCursor = async () => subscribed(await alice.subscribe({ name: 't' })).cursor;
        expect(await refreshCursor()).toBe('c0');

        // A quiet batch whose upstream cursor moved.
        await vi.advanceTimersByTimeAsync(30_000);
        expect(await refreshCursor()).toBe('c1');

        // evt_2 waits for its answer, under the 60 s after which a POST counts as timed out, so the next quiet batch leaves the watermark behind it.
        await vi.advanceTimersByTimeAsync(30_000);
        await post.until(2);
        await vi.advanceTimersByTimeAsync(30_000);
        expect(check).toHaveBeenCalledTimes(4);
        expect(await refreshCursor()).toBe('c1');

        // Once evt_2 is acknowledged, the watermark moves past it to the quiet batch that came meanwhile, and the next quiet batch catches up.
        acknowledge({ status: 200, body: '' });
        await settle();
        expect(await refreshCursor()).toBe('c3');
        await vi.advanceTimersByTimeAsync(30_000);
        expect(await refreshCursor()).toBe('c4');
    });

    describe('a refresh without a cursor on a replica that did not watch the subscription', () => {
        // A subscription created on A and refreshed without a cursor on B, whose loop starts at the next interval.
        async function takenOver(checkB: Check) {
            const store = new InMemoryWebhookSubscriptionStore();
            const a = replica({ webhookStore: store });
            const b = replica({ webhookStore: store });
            const quiet = (_ctx: CheckContext, _args: Record<string, unknown>, cursor: string | null) => ({ events: [], cursor });
            a.events.registerEvent('t', { payloadSchema: P, check: quiet });
            const check = vi.fn<Check>(checkB);
            b.events.registerEvent('t', { payloadSchema: P, check });
            subscribed(await client(a.events).subscribe({ name: 't' }));
            const refresh = () => client(b.events).subscribe({ name: 't' });
            expect(subscribed(await refresh()).cursor).toBeNull();
            await vi.advanceTimersByTimeAsync(5000);
            return { b, check, refresh };
        }

        it('starts from the cursor of its first check for a type with replay, dropping the events of that call', async () => {
            const { b, check, refresh } = await takenOver((_ctx, _args, cursor) =>
                cursor === null ? { events: [{ eventId: 'evt_1', data: { n: 1 } }], cursor: 'h1' } : { events: [], cursor: 'h1' }
            );
            await settle();
            expect(check.mock.calls.map(([, , cursor]) => cursor)).toEqual([null]);
            expect(b.post.requests).toEqual([]);
            // The watermark moved as for a quiet batch, and the loop goes on from there.
            expect(subscribed(await refresh()).cursor).toBe('h1');
            await vi.advanceTimersByTimeAsync(5000);
            expect(check.mock.calls.map(([, , cursor]) => cursor)).toEqual([null, 'h1']);
            expect(b.post.requests).toEqual([]);
        });

        it('delivers the events of its first check for a type without replay, as it delivers those of every later call', async () => {
            const { b, check } = await takenOver(() => ({ events: [{ eventId: 'evt_1', data: { n: 1 } }], cursor: null }));
            await b.post.until(1);
            await settle();
            expect(check.mock.calls.map(([, , cursor]) => cursor)).toEqual([null]);
            expect(b.post.deliveries().map(request => bodyOf(request))).toEqual([
                expect.objectContaining({ eventId: 'evt_1', data: { n: 1 }, cursor: null })
            ]);
        });
    });
});

describe('checkNow()', () => {
    // A check type over `rows`, which stand for a table every replica reads: the cursor counts the rows read, and `min` filters them.
    function table(rows: number[]): Check {
        return (ctx, args, cursor) => {
            const from = cursor === null ? rows.length : Number(cursor);
            const to = Math.min(rows.length, from + (ctx.maxEvents ?? rows.length));
            const events = rows
                .slice(from, to)
                .flatMap((n, index) => (n >= Number(args.min ?? 0) ? [{ eventId: `row_${from + index}`, data: { n } }] : []));
            return { events, cursor: String(to), hasMore: to < rows.length };
        };
    }

    type AsyncCheck = (...args: Parameters<Check>) => ReturnType<Check> | Promise<ReturnType<Check>>;

    // A replica started a second after A served the subscribe, on the same store, with nothing in memory; A's loop has not run.
    async function cold(store: WebhookSubscriptionStore, check: AsyncCheck, options: Parameters<typeof replica>[0] = {}) {
        await vi.advanceTimersByTimeAsync(1000);
        const b = replica({ webhookStore: store, ...options });
        return { ...b, handle: b.events.registerEvent('t', { payloadSchema: P, check }) };
    }

    // A store with one subscription to `t`, from now, that replica A served.
    async function subscribedOnA(rows: number[], store: WebhookSubscriptionStore = new InMemoryWebhookSubscriptionStore()) {
        const a = replica({ webhookStore: store });
        a.events.registerEvent('t', { payloadSchema: P, check: table(rows) });
        const created = subscribed(await client(a.events).subscribe({ name: 't' }));
        return { store, a, created };
    }

    const sent = (post: ReturnType<typeof receiver>) => post.deliveries().map(request => bodyOf(request).eventId ?? bodyOf(request).type);
    const eventsOf = (post: ReturnType<typeof receiver>) => post.deliveries().flatMap(request => bodyOf(request).eventId ?? []);
    const bodies = (post: ReturnType<typeof receiver>) => post.deliveries().map(request => bodyOf(request));

    it('delivers on a replica that did not serve the subscribe, once settled() resolves, the event a poll on a third reads from the same cursor', async () => {
        const rows: number[] = [];
        const { store, a, created } = await subscribedOnA(rows);
        const b = await cold(store, table(rows));
        const c = await cold(store, table(rows));
        for (const { events } of [a, b, c]) {
            const list = resultOf(await client(events).rpc('events/list')) as ListEventsResult;
            expect(list.events.map(descriptor => [descriptor.name, descriptor.delivery])).toEqual([['t', ['poll', 'push', 'webhook']]]);
        }

        const before = String(rows.length);
        rows.push(7);
        b.handle.checkNow(before);
        // No timer runs: settled() alone covers the store listing, the check call and the POSTs.
        await b.events.settled();
        const [delivery, gap] = b.post.requests;
        expect(delivery!.headers['X-MCP-Subscription-Id']).toBe(created.id);
        expect(bodyOf(delivery!)).toMatchObject({ eventId: 'row_0', name: 't', data: { n: 7 }, cursor: '1' });
        expect(await verifies(delivery!, SECRET)).toBe(true);
        expect(a.post.deliveries()).toEqual([]);

        const polled = resultOf(await client(c.events).rpc('events/poll', { name: 't', cursor: created.cursor })) as PollEventsResult;
        expect(polled).toMatchObject({ events: [{ eventId: 'row_0', name: 't', data: { n: 7 } }], cursor: '1' });

        // B started after the subscription was created and cannot tell what a process before it left undelivered: it says so once.
        expect(bodyOf(gap!)).toEqual({ type: 'gap', cursor: '1' });
        rows.push(8);
        b.handle.checkNow('1');
        await b.events.settled();
        expect(sent(b.post)).toEqual(['row_0', 'gap', 'row_1']);
    });

    it('tells a gap once as it begins to deliver from a cursor to a subscription another replica created, whichever started first', async () => {
        const rows: number[] = [];
        const store = new InMemoryWebhookSubscriptionStore();
        const b = replica({ webhookStore: store });
        const handle = b.events.registerEvent('t', { payloadSchema: P, check: table(rows) });
        await vi.advanceTimersByTimeAsync(1000);
        await subscribedOnA(rows, store);
        rows.push(1);
        handle.checkNow('0');
        await b.events.settled();
        rows.push(2);
        handle.checkNow('1');
        await b.events.settled();
        expect(bodies(b.post)).toEqual([
            expect.objectContaining({ eventId: 'row_0', cursor: '1' }),
            { type: 'gap', cursor: '1' },
            expect.objectContaining({ eventId: 'row_1', cursor: '2' })
        ]);
    });

    it('tells a gap on the instance that delivers next, when one before it ended with an event still being retried', async () => {
        const rows: number[] = [];
        const { store } = await subscribedOnA(rows);
        // The receiver is down while the first instance runs; the host ends it with the retry waiting.
        const first = await cold(store, table(rows), { respond: echo(() => ({ status: 503, body: '' })) });
        rows.push(1);
        first.handle.checkNow('0');
        const budget = new AbortController();
        const cut = first.events.settled({ signal: budget.signal }).catch(() => {});
        await first.post.until(1);
        budget.abort();
        await cut;
        expect(sent(first.post)).toEqual(['row_0']);
        first.hook.restart();

        const second = await cold(store, table(rows));
        rows.push(2);
        second.handle.checkNow('1');
        await second.events.settled();
        expect(bodies(second.post)).toEqual([expect.objectContaining({ eventId: 'row_1', cursor: '2' }), { type: 'gap', cursor: '2' }]);
    });

    it('delivers each event once in a process that runs the loop, whichever of the two reads it first', async () => {
        const rows: number[] = [];
        const check = vi.fn(table(rows));
        const { events, post } = replica();
        const handle = events.registerEvent('t', { payloadSchema: P, check });
        subscribed(await client(events).subscribe({ name: 't' }));

        rows.push(1);
        handle.checkNow('0');
        await events.settled();
        await vi.advanceTimersByTimeAsync(15_000);
        expect(sent(post)).toEqual(['row_0']);

        rows.push(2);
        await vi.advanceTimersByTimeAsync(5000);
        await post.until(3);
        // The loop is past the cursor of this call, which reads from the loop's position.
        handle.checkNow('1');
        await events.settled();
        expect(check.mock.calls.at(-1)![2]).toBe('2');
        await vi.advanceTimersByTimeAsync(15_000);
        expect(sent(post)).toEqual(['row_0', 'row_1']);
    });

    it('hands a page over once when a run of the loop and a call read it at the same time', async () => {
        const rows: number[] = [];
        const read = table(rows);
        let release!: () => void;
        const held = new Promise<void>(resolve => (release = resolve));
        let runs = 0;
        // The first read from a cursor, the loop's, answers only once released.
        const check: AsyncCheck = async (ctx, args, cursor) => {
            const result = read(ctx, args, cursor);
            if (cursor !== null && ++runs === 1) await held;
            return result;
        };
        const { events, post } = replica();
        const handle = events.registerEvent('t', { payloadSchema: P, check });
        subscribed(await client(events).subscribe({ name: 't' }));
        rows.push(1);
        await vi.advanceTimersByTimeAsync(5000);
        handle.checkNow('0');
        await events.settled();
        expect(sent(post)).toEqual(['row_0']);

        release();
        await vi.advanceTimersByTimeAsync(15_000);
        expect(runs).toBeGreaterThan(2);
        expect(sent(post)).toEqual(['row_0']);
    });

    it('delivers once when the call comes while a run of the loop has been reading for longer than an interval', async () => {
        const rows: number[] = [];
        const read = table(rows);
        let slow = true;
        // The loop's first read from '0' takes 12 seconds.
        const check: AsyncCheck = async (ctx, args, cursor) => {
            const result = read(ctx, args, cursor);
            if (cursor === '0' && slow) {
                slow = false;
                await new Promise(resolve => setTimeout(resolve, 12_000));
            }
            return result;
        };
        const { events, post } = replica();
        const handle = events.registerEvent('t', { payloadSchema: P, check });
        subscribed(await client(events).subscribe({ name: 't' }));
        rows.push(1);
        await vi.advanceTimersByTimeAsync(11_000);
        handle.checkNow('0');
        await events.settled();
        expect(sent(post)).toEqual(['row_0']);
        await vi.advanceTimersByTimeAsync(20_000);
        expect(sent(post)).toEqual(['row_0']);
    });

    it('reads from its cursor in a process whose loop timers were dropped, with a gap unless that is where the loop stopped', async () => {
        const rows: number[] = [];
        const { events, post } = replica();
        const handle = events.registerEvent('t', { payloadSchema: P, check: table(rows) });
        subscribed(await client(events).subscribe({ name: 't' }));
        subscribed(await client(events).subscribe({ name: 't', url: OTHER_HOOK }));
        dropTimers();
        await vi.advanceTimersByTimeAsync(10_001);

        // The call begins where both loops stopped: nothing went unread.
        rows.push(1);
        handle.checkNow('0');
        await events.settled();
        expect(sent(post)).toEqual(['row_0', 'row_0']);

        // A later call reads from its own cursor, not from where a loop stopped, and tells no gap again.
        rows.push(2, 3);
        handle.checkNow('2');
        await events.settled();
        expect(sent(post)).toEqual(['row_0', 'row_0', 'row_2', 'row_2']);
    });

    it('tells a gap at once when it finds the loop stopped short of its cursor, as after a check that failed while the loop was taken to run', async () => {
        const rows: number[] = [];
        const onerror = vi.fn();
        const check = vi.fn<Check>(table(rows));
        const { events, post } = replica({ onerror });
        const handle = events.registerEvent('t', { payloadSchema: P, check });
        subscribed(await client(events).subscribe({ name: 't' }));
        dropTimers();
        await vi.advanceTimersByTimeAsync(1000);

        // A second after the subscribe the loop is not yet overdue, so the failed read is left to it.
        rows.push(1);
        check.mockImplementationOnce(() => {
            throw new Error('upstream down');
        });
        handle.checkNow('0');
        await events.settled();
        expect(onerror).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: 'upstream down' }));
        expect(sent(post)).toEqual([]);

        // No timer ever ran it: the next call reads from its cursor, past row_0.
        await vi.advanceTimersByTimeAsync(11_000);
        rows.push(2);
        handle.checkNow('1');
        await events.settled();
        expect(bodies(post)).toEqual([{ type: 'gap', cursor: '0' }, expect.objectContaining({ eventId: 'row_1', cursor: '2' })]);
    });

    it('has the loop read on at once after a page with more waiting, which settled() waits for, in a process whose timers were dropped', async () => {
        const total = 150;
        // One row a page, whatever maxEvents allows.
        const check = vi.fn<Check>((_ctx, _args, cursor) => {
            const from = cursor === null ? 0 : Number(cursor);
            if (cursor === null || from >= total) return { events: [], cursor: String(from) };
            return { events: [{ eventId: `row_${from}`, data: { n: from } }], cursor: String(from + 1), hasMore: from + 1 < total };
        });
        const { events, post } = replica();
        const handle = events.registerEvent('t', { payloadSchema: P, check });
        subscribed(await client(events).subscribe({ name: 't' }));
        dropTimers();
        await vi.advanceTimersByTimeAsync(1000);

        handle.checkNow('0');
        await events.settled();
        expect(sent(post)).toEqual(Array.from({ length: total }, (_, n) => `row_${n}`));
    });

    it('keeps the pace of the loop on a backlog larger than the engine holds, so no event is abandoned', async () => {
        const rows = Array.from({ length: 10_500 }, (_, n) => n);
        const onerror = vi.fn();
        const { events, post } = replica({ onerror });
        const handle = events.registerEvent('t', { payloadSchema: P, check: table(rows) });
        subscribed(await client(events).subscribe({ name: 't', cursor: '0' }));
        handle.checkNow('0');
        handle.checkNow('1');
        await events.settled();
        expect(onerror).not.toHaveBeenCalled();
        expect(sent(post)).toHaveLength(rows.length);
        expect(new Set(sent(post))).toEqual(new Set(rows.map(n => `row_${n}`)));
    });

    it('delivers again from the loop of another replica, under the same eventId', async () => {
        const rows: number[] = [];
        const { store, a } = await subscribedOnA(rows);
        const b = await cold(store, table(rows));
        rows.push(1);
        b.handle.checkNow('0');
        await b.events.settled();
        await vi.advanceTimersByTimeAsync(5000);
        await a.post.until(2);
        expect([eventsOf(b.post), eventsOf(a.post)]).toEqual([['row_0'], ['row_0']]);
    });

    it('runs check with the arguments of each subscription, so each gets only its events', async () => {
        const rows: number[] = [];
        const { store, a, created: all } = await subscribedOnA(rows);
        const large = subscribed(await client(a.events).subscribe({ name: 't', arguments: { min: 10 } }));
        const check = vi.fn(table(rows));
        const b = await cold(store, check);
        rows.push(1, 10);
        b.handle.checkNow('0');
        await b.events.settled();
        expect(check.mock.calls.map(([ctx, args, cursor]) => [ctx.subscriptionId, ctx.mode, args, cursor])).toEqual([
            [all.id, 'webhook', {}, '0'],
            [large.id, 'webhook', { min: 10 }, '0']
        ]);
        const delivered = b.post.requests.flatMap(request => {
            const { eventId } = bodyOf(request);
            return eventId === undefined ? [] : [[request.headers['X-MCP-Subscription-Id'], eventId]];
        });
        expect(delivered.sort()).toEqual(
            [
                [all.id, 'row_0'],
                [all.id, 'row_1'],
                [large.id, 'row_1']
            ].sort()
        );
    });

    it('runs check for several subscriptions at once, so a slow upstream does not leave the last of them unread', async () => {
        const rows: number[] = [];
        const { store, a } = await subscribedOnA(rows);
        for (const min of [1, 2, 3, 4]) subscribed(await client(a.events).subscribe({ name: 't', arguments: { min } }));
        const read = table(rows);
        const check = vi.fn<AsyncCheck>(async (ctx, args, cursor) => {
            await new Promise(resolve => setTimeout(resolve, 10_000));
            return read(ctx, args, cursor);
        });
        const b = await cold(store, check);
        rows.push(5);
        b.handle.checkNow('0');
        await settle();
        expect(check).toHaveBeenCalledTimes(5);
        await vi.advanceTimersByTimeAsync(10_000);
        await b.events.settled();
        expect(eventsOf(b.post)).toEqual(['row_0', 'row_0', 'row_0', 'row_0', 'row_0']);
    });

    it('reads page after page to the end before settled() resolves, each from the record as the store holds it', async () => {
        const rows: number[] = [];
        const { store } = await subscribedOnA(rows);
        const check = vi.fn(table(rows));
        const b = await cold(store, check);
        rows.push(...Array.from({ length: 150 }, (_, n) => n));
        b.handle.checkNow('0');
        await b.events.settled();
        expect(check.mock.calls.map(([ctx, , cursor]) => [cursor, ctx.maxEvents])).toEqual([
            ['0', 100],
            ['100', 100]
        ]);
        expect(new Set(eventsOf(b.post))).toEqual(new Set(rows.map(n => `row_${n}`)));
        // The 150 events, and the gap a replica that started later tells once.
        expect(b.post.requests).toHaveLength(151);
    });

    it('stops reading once the subscription ends: at once on the instance that ended it, and at the next page when another did', async () => {
        const rows = Array.from({ length: 250 }, (_, n) => n);
        const { store, a } = await subscribedOnA([]);
        const read = table(rows);
        const releases: Array<() => void> = [];
        // The read of the second page answers only once released.
        const held = (): AsyncCheck => async (ctx, args, cursor) => {
            const result = read(ctx, args, cursor);
            if (cursor === '100') await new Promise<void>(resolve => releases.push(resolve));
            return result;
        };
        const checkB = vi.fn(held());
        const checkC = vi.fn(held());
        const b = await cold(store, checkB);
        const c = await cold(store, checkC);
        b.handle.checkNow('0');
        c.handle.checkNow('0');
        await b.post.until(10);
        await c.post.until(10);
        await settle();
        expect(releases).toHaveLength(2);

        // B serves the unsubscribe itself; C learns of it from the store.
        await client(b.events).unsubscribe({ name: 't' });
        for (const release of releases) release();
        await b.events.settled();
        await c.events.settled();
        const ofSecondPage = (post: typeof b.post) => eventsOf(post).filter(eventId => Number(String(eventId).slice(4)) >= 100);
        expect(ofSecondPage(b.post)).toEqual([]);
        expect(checkB).toHaveBeenCalledTimes(2);
        // C handed over the page it was reading, of which only the ten POSTs that start at once went out, and read no third page.
        expect(ofSecondPage(c.post).length).toBeLessThanOrEqual(10);
        expect(checkC).toHaveBeenCalledTimes(2);
        expect(a.post.deliveries()).toEqual([]);
    });

    it('stops after 100 pages for a subscription, and a gap envelope tells of the rest', async () => {
        const rows = Array.from({ length: 101 }, (_, n) => n);
        const { store } = await subscribedOnA([]);
        // One row a page, whatever maxEvents allows.
        const check = vi.fn<Check>((_ctx, _args, cursor) => {
            const from = Number(cursor);
            return { events: [{ eventId: `row_${from}`, data: { n: from } }], cursor: String(from + 1), hasMore: from + 1 < rows.length };
        });
        const b = await cold(store, check);
        b.handle.checkNow('0');
        await b.events.settled();
        expect(check).toHaveBeenCalledTimes(100);
        expect(b.post.requests).toHaveLength(101);
        expect(bodyOf(b.post.requests.at(-1)!)).toEqual({ type: 'gap', cursor: '100' });
    });

    it('stops reading where the engine has no room for another page, with a gap, and abandons nothing', async () => {
        const rows = Array.from({ length: 6000 }, (_, n) => n);
        const { store } = await subscribedOnA([]);
        const onerror = vi.fn();
        const check = vi.fn(table(rows));
        // The receiver answers nothing, so all but the ten POSTs in flight wait in the engine.
        const b = await cold(store, check, { onerror, respond: () => new Promise<WebhookSendOutcome>(() => {}) });
        b.handle.checkNow('0');
        await b.post.until(10);
        await settle();
        expect(check).toHaveBeenCalledTimes(60);

        rows.push(...Array.from({ length: 6000 }, (_, n) => 6000 + n));
        b.handle.checkNow('6000');
        await settle();
        await settle();
        // 5 990 wait already: 40 more pages fit under the 10 000 the engine holds.
        expect(check).toHaveBeenCalledTimes(100);
        expect(onerror).not.toHaveBeenCalled();
    });

    it('ends a subscription whose check throws forbidden, and does not make an onUnsubscribe that awaits settled() wait for itself', async () => {
        const { store, created } = await subscribedOnA([]);
        const b = replica({ webhookStore: store });
        const onUnsubscribe = vi.fn(() => b.events.settled());
        const handle = b.events.registerEvent('t', {
            payloadSchema: P,
            onUnsubscribe,
            check: () => {
                throw revoked();
            }
        });
        handle.checkNow('0');
        await b.events.settled();
        expect(bodies(b.post)).toEqual([{ type: 'terminated', error: REVOKED }]);
        expect(await store.get(created.id)).toBeUndefined();
        expect(onUnsubscribe).toHaveBeenCalledOnce();
    });

    it('reports another error of check, and where no loop runs tells the subscription of a gap before settled() resolves', async () => {
        const rows: number[] = [];
        const { store } = await subscribedOnA(rows);
        const onerror = vi.fn();
        const b = await cold(
            store,
            () => {
                throw new Error('upstream down');
            },
            { onerror }
        );
        rows.push(1);
        b.handle.checkNow('0');
        await b.events.settled();
        expect(onerror).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: 'upstream down' }));
        expect(bodies(b.post)).toEqual([{ type: 'gap', cursor: '0' }]);

        // Another instance, which reads from a later cursor, need not know of it.
        const c = await cold(store, table(rows));
        rows.push(2);
        c.handle.checkNow('1');
        await c.events.settled();
        expect(eventsOf(c.post)).toEqual(['row_1']);
    });

    it('leaves what a call could not read to the loop where it runs, with no gap', async () => {
        const rows: number[] = [];
        const onerror = vi.fn();
        const check = vi.fn<Check>(table(rows));
        const { events, post } = replica({ onerror });
        const handle = events.registerEvent('t', { payloadSchema: P, check });
        subscribed(await client(events).subscribe({ name: 't' }));
        rows.push(1);
        check.mockImplementationOnce(() => {
            throw new Error('upstream down');
        });
        handle.checkNow('0');
        await events.settled();
        expect(onerror).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: 'upstream down' }));
        await vi.advanceTimersByTimeAsync(5000);
        await post.until(2);
        await vi.advanceTimersByTimeAsync(5000);
        expect(sent(post)).toEqual(['row_0']);
    });

    it('takes null as from now: nothing for a type with replay where no loop runs, and the events of a type without replay', async () => {
        const rows: number[] = [];
        const waiting: number[] = [];
        const pulse: Check = () => ({ events: waiting.splice(0).map(n => ({ eventId: `pulse_${n}`, data: { n } })), cursor: null });
        const { store, a } = await subscribedOnA(rows);
        a.events.registerEvent('pulse', { payloadSchema: P, check: pulse });
        subscribed(await client(a.events).subscribe({ name: 'pulse' }));
        const b = await cold(store, table(rows));
        const pulses = b.events.registerEvent('pulse', { payloadSchema: P, check: pulse });

        rows.push(1);
        b.handle.checkNow(null);
        await b.events.settled();
        expect(b.post.requests).toEqual([]);

        waiting.push(1);
        pulses.checkNow(null);
        await b.events.settled();
        await vi.advanceTimersByTimeAsync(1000);
        expect(bodies(b.post)).toEqual([expect.objectContaining({ eventId: 'pulse_1', cursor: null })]);
    });

    it('reads the calls made before a pass starts in one pass, from each of their cursors in any order, and hands an event over once', async () => {
        const rows: number[] = [];
        const store = new FlakyStore();
        await subscribedOnA(rows, store);
        const check = vi.fn(table(rows));
        const b = await cold(store, check);
        const listings = store.listings;
        rows.push(1, 2, 3);
        // The call for the later rows comes first, as when two requests record changes at the same time.
        b.handle.checkNow('2');
        b.handle.checkNow('0');
        b.handle.checkNow('2');
        await b.events.settled();
        expect(store.listings - listings).toBe(1);
        expect(check.mock.calls.map(([, , cursor]) => cursor)).toEqual(['2', '0']);
        expect(eventsOf(b.post).sort()).toEqual(['row_0', 'row_1', 'row_2']);
    });

    it('delivers each event once for a call per change, when the calls come while a pass runs', async () => {
        const rows: number[] = [];
        const store = new FlakyStore();
        await subscribedOnA(rows, store);
        const read = table(rows);
        let release!: () => void;
        const held = new Promise<void>(resolve => (release = resolve));
        let runs = 0;
        // The first read answers only once released, so the calls after it wait for one pass.
        const b = await cold(store, async (ctx, args, cursor) => {
            const result = read(ctx, args, cursor);
            if (++runs === 1) await held;
            return result;
        });
        const listings = store.listings;
        for (let change = 0; change < 50; change++) {
            rows.push(change);
            b.handle.checkNow(String(change));
            await settle();
        }
        release();
        await b.events.settled();
        expect(store.listings - listings).toBe(2);
        expect(eventsOf(b.post)).toHaveLength(50);
        expect(new Set(eventsOf(b.post)).size).toBe(50);
    });

    it('holds 100 cursors for one pass: a call past them is reported, and the pass gives its subscriptions a gap', async () => {
        const rows: number[] = [];
        const { store } = await subscribedOnA(rows);
        const onerror = vi.fn();
        const b = await cold(store, table(rows), { onerror });
        rows.push(...Array.from({ length: 102 }, (_, n) => n));
        for (let change = 101; change >= 0; change--) b.handle.checkNow(String(change));
        await b.events.settled();
        expect(onerror).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ message: expect.stringContaining('dropped a checkNow() call, past the 100 cursors') })
        );
        // The rows after the cursors it held, and a gap for the two it dropped.
        expect(eventsOf(b.post)).toHaveLength(100);
        expect(sent(b.post).filter(body => body === 'gap')).toEqual(['gap']);
    });

    it('gives up on a pass whose check never answers, hands over nothing of it later, and gives a gap at the next call', async () => {
        const rows: number[] = [];
        const { store } = await subscribedOnA(rows);
        const read = table(rows);
        let release!: () => void;
        const held = new Promise<void>(resolve => (release = resolve));
        let runs = 0;
        // The first read answers only once released, as one the host dropped with its request never does.
        const check: AsyncCheck = async (ctx, args, cursor) => {
            const result = read(ctx, args, cursor);
            if (++runs === 1) await held;
            return result;
        };
        const onerror = vi.fn();
        const b = await cold(store, check, { onerror });
        rows.push(1);
        b.handle.checkNow('0');
        await settle();
        await vi.advanceTimersByTimeAsync(61_000);
        await b.events.settled();
        expect(onerror).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ message: expect.stringContaining('gave up on a pass that made no progress') })
        );
        release();
        await settle();
        expect(b.post.requests).toEqual([]);

        rows.push(2);
        b.handle.checkNow('1');
        await b.events.settled();
        expect(bodies(b.post)).toEqual([{ type: 'gap', cursor: '1' }, expect.objectContaining({ eventId: 'row_1', cursor: '2' })]);
    });

    it('gives a gap, where no loop runs, for what a pass whose store listing failed three times did not read', async () => {
        const store = new FlakyStore();
        const rows: number[] = [];
        const onerror = vi.fn();
        await subscribedOnA(rows, store);
        const b = await cold(store, table(rows), { onerror });
        rows.push(1, 2);
        store.fail(3, 0);
        b.handle.checkNow('0');
        const failing = b.events.settled();
        await vi.advanceTimersByTimeAsync(300);
        await failing;
        expect(onerror).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: 'store unavailable' }));

        b.handle.checkNow('1');
        await b.events.settled();
        expect(bodies(b.post)).toEqual([{ type: 'gap', cursor: '1' }, expect.objectContaining({ eventId: 'row_1', cursor: '2' })]);
    });

    describe('a subscribe or refresh from a cursor, in a process that runs no timer', () => {
        it('replays from the cursor of a refresh on an instance that did not watch the subscription, before settled() resolves', async () => {
            const rows: number[] = [];
            const { store, created } = await subscribedOnA(rows);
            // Rows no instance was told of.
            rows.push(...Array.from({ length: 250 }, (_, n) => n));
            const check = vi.fn(table(rows));
            const c = await cold(store, check);
            const refreshed = subscribed(await client(c.events).subscribe({ name: 't', cursor: created.cursor }));
            expect(refreshed).toMatchObject({ id: created.id, cursor: '0', truncated: false });
            dropTimers();
            await c.events.settled();
            expect(check.mock.calls.map(([, , cursor]) => cursor)).toEqual(['0', '100', '200']);
            // Each row once, in the order the receiver's answers allow, and no gap.
            expect(sent(c.post).sort()).toEqual(rows.map(n => `row_${n}`).sort());

            // A call for a later row finds the loop where it stopped, and tells no gap.
            await vi.advanceTimersByTimeAsync(11_000);
            rows.push(250);
            c.handle.checkNow('250');
            await c.events.settled();
            expect(sent(c.post).slice(250)).toEqual(['row_250']);
        });

        it('starts a loop that stopped again from the cursor of a refresh, which the refresh then answers with', async () => {
            const rows: number[] = [];
            const store = new InMemoryWebhookSubscriptionStore();
            const check = vi.fn(table(rows));
            const a = replica({ webhookStore: store });
            a.events.registerEvent('t', { payloadSchema: P, check });
            subscribed(await client(a.events).subscribe({ name: 't' }));
            dropTimers();
            // Another instance delivers three rows; a fourth is written, and no instance is told.
            const b = await cold(store, table(rows));
            rows.push(1, 2, 3);
            b.handle.checkNow('0');
            await b.events.settled();
            rows.push(4);
            await vi.advanceTimersByTimeAsync(11_000);

            check.mockClear();
            const refreshed = subscribed(await client(a.events).subscribe({ name: 't', cursor: '3' }));
            expect(refreshed).toMatchObject({ cursor: '3', truncated: false });
            await a.events.settled();
            expect(check.mock.calls.map(([, , cursor]) => cursor)).toEqual(['3']);
            expect(bodies(a.post)).toEqual([expect.objectContaining({ eventId: 'row_3', cursor: '4' })]);
        });

        it('leaves a loop that runs where it is on a refresh with a cursor', async () => {
            const rows: number[] = [];
            const check = vi.fn(table(rows));
            const { events, post } = replica();
            events.registerEvent('t', { payloadSchema: P, check });
            subscribed(await client(events).subscribe({ name: 't' }));
            rows.push(1);
            await vi.advanceTimersByTimeAsync(5000);
            await post.until(2);
            await settle();
            check.mockClear();
            expect(subscribed(await client(events).subscribe({ name: 't', cursor: '0' }))).toMatchObject({ cursor: '1', truncated: false });
            await events.settled();
            expect(check).not.toHaveBeenCalled();
            expect(sent(post)).toEqual(['row_0']);
        });

        it('reads the pages after the first of a new subscription before settled() resolves', async () => {
            const rows = Array.from({ length: 250 }, (_, n) => n);
            const check = vi.fn(table(rows));
            const { events, post } = replica();
            events.registerEvent('t', { payloadSchema: P, check });
            subscribed(await client(events).subscribe({ name: 't', cursor: '0' }));
            dropTimers();
            await events.settled();
            expect(check.mock.calls.map(([, , cursor]) => cursor)).toEqual(['0', '100', '200']);
            expect(sent(post).sort()).toEqual(rows.map(n => `row_${n}`).sort());
        });
    });
});

describe('termination', () => {
    it('terminates with a signed envelope and forgets the subscription', async () => {
        const onSubscribe = vi.fn();
        const onUnsubscribe = vi.fn();
        const store = new InMemoryWebhookSubscriptionStore();
        const { events, post, hook } = replica({ webhookStore: store });
        const handle = events.registerEvent('e', { emitOnly: true, payloadSchema: P, onSubscribe, onUnsubscribe });
        const alice = client(events);
        const { id } = subscribed(await alice.subscribe());
        await handle.terminate(new EventsError('forbidden', 'Forbidden', { reason: 'Access revoked' }));
        expect(onUnsubscribe).toHaveBeenCalledOnce();
        expect((onUnsubscribe.mock.calls[0]![0] as EventContext).signal.aborted).toBe(true);
        expect(await store.get(id)).toBeUndefined();
        expect(hook.state()).toMatchObject({ webhookSubscriptions: 0, webhookExpiryTimers: 0 });

        await post.until(2);
        const terminated = post.requests[1]!;
        expect(bodyOf(terminated)).toEqual({
            type: 'terminated',
            error: { code: -32_024, message: 'Forbidden', data: { reason: 'Access revoked' } }
        });
        expect(terminated.headers).toMatchObject({
            'webhook-id': expect.stringMatching(/^msg_terminated_[\w-]+$/),
            'X-MCP-Subscription-Id': id
        });
        expect(await verifies(terminated, SECRET)).toBe(true);

        const again = subscribed(await alice.subscribe());
        expect(again.id).toBe(id);
        expect(onSubscribe).toHaveBeenCalledTimes(2);
        expect(post.requests.filter(request => isVerification(request))).toHaveLength(2);
    });

    it('sends a terminated body without error data JSON cannot carry, reports it once, and leaves no rejection unhandled', async () => {
        const unhandled = vi.fn();
        process.on('unhandledRejection', unhandled);
        try {
            const onerror = vi.fn();
            const store = new InMemoryWebhookSubscriptionStore();
            const { events, post } = replica({ webhookStore: store, onerror });
            const handle = events.registerEvent('e', { emitOnly: true, payloadSchema: P });
            const { id } = subscribed(await client(events).subscribe());
            await handle.terminate(new EventsError('forbidden', 'Forbidden', { userId: 1n }));
            expect(await store.get(id)).toBeUndefined();

            await post.until(2);
            expect(bodyOf(post.requests[1]!)).toEqual({ type: 'terminated', error: { code: -32_024, message: 'Forbidden' } });
            expect(await verifies(post.requests[1]!, SECRET)).toBe(true);
            expect(onerror).toHaveBeenCalledOnce();
            expect(onerror).toHaveBeenCalledWith(
                expect.objectContaining({
                    message: expect.stringContaining(`webhook subscription ${id}: sent its terminated body without`)
                })
            );
            vi.useRealTimers();
            await new Promise(resolve => setImmediate(resolve));
            expect(unhandled).not.toHaveBeenCalled();
        } finally {
            process.off('unhandledRejection', unhandled);
        }
    });

    it('terminates only the subscription with the given subscriptionId, and remove() ends the rest', async () => {
        const store = new InMemoryWebhookSubscriptionStore();
        const { events, post } = replica({ webhookStore: store });
        const handle = events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        const alice = client(events);
        const one = subscribed(await alice.subscribe({ arguments: { k: 1 } }));
        const two = subscribed(await alice.subscribe({ arguments: { k: 2 } }));
        await handle.terminate(new EventsError('forbidden', 'Forbidden'), { subscriptionId: two.id });
        expect((await stored(store)).map(record => record.id)).toEqual([one.id]);
        await post.until(2);
        expect(post.deliveries().map(request => request.headers['X-MCP-Subscription-Id'])).toEqual([two.id]);

        handle.remove();
        await post.until(3);
        await settle();
        expect(bodyOf(post.requests[2]!)).toMatchObject({ type: 'terminated', error: { code: -32_023, data: { kind: 'event' } } });
        expect(post.requests[2]!.headers['X-MCP-Subscription-Id']).toBe(one.id);
        expect(await stored(store)).toEqual([]);
    });

    it('ends a check-kind subscription whose check throws forbidden, and reports other errors', async () => {
        const onerror = vi.fn();
        const onUnsubscribe = vi.fn();
        const check = vi
            .fn<Check>()
            .mockReturnValueOnce({ events: [], cursor: 'c0' })
            .mockImplementationOnce(() => {
                throw new Error('upstream down');
            })
            .mockImplementation(() => {
                throw new EventsError('forbidden', 'Forbidden', { reason: 'Access revoked' });
            });
        const store = new InMemoryWebhookSubscriptionStore();
        const { events, post } = replica({ webhookStore: store, onerror });
        events.registerEvent('t', { payloadSchema: P, check, onUnsubscribe });
        const { id } = subscribed(await client(events).subscribe({ name: 't' }));

        await vi.advanceTimersByTimeAsync(5000);
        expect(onerror).toHaveBeenCalledWith(expect.objectContaining({ message: 'upstream down' }));
        expect(await store.get(id)).toBeDefined();

        await vi.advanceTimersByTimeAsync(5000);
        await post.until(2);
        await settle();
        expect(bodyOf(post.requests[1]!)).toEqual({
            type: 'terminated',
            error: { code: -32_024, message: 'Forbidden', data: { reason: 'Access revoked' } }
        });
        expect(await store.get(id)).toBeUndefined();
        expect(onUnsubscribe).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(check).toHaveBeenCalledTimes(3);
    });

    it.each(['get', 'delete'] as const)(
        'ends a check-kind subscription whose check throws forbidden at the next run of its loop when the first end fails on a store %s',
        async method => {
            const store = new FailingStore();
            const onerror = vi.fn();
            const onUnsubscribe = vi.fn();
            let runs = 0;
            const check = vi.fn<Check>((_ctx, _args, cursor) => {
                if (cursor === null) return { events: [], cursor: 'c0' };
                // The end that follows the first terminal error meets a failing store call.
                if (++runs === 1) store.failNext(method);
                throw revoked();
            });
            const { events, post } = replica({ webhookStore: store, onerror });
            events.registerEvent('t', { payloadSchema: P, check, onUnsubscribe });
            const { id } = subscribed(await client(events).subscribe({ name: 't' }));

            await vi.advanceTimersByTimeAsync(5000);
            expect(onerror).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: `store ${method} failed` }));
            expect(await store.get(id)).toBeDefined();
            expect(post.deliveries()).toEqual([]);

            await vi.advanceTimersByTimeAsync(5000);
            await post.until(2);
            await settle();
            expect(bodyOf(post.requests[1]!)).toEqual({ type: 'terminated', error: REVOKED });
            expect(await store.get(id)).toBeUndefined();
            expect(onUnsubscribe).toHaveBeenCalledOnce();
            await vi.advanceTimersByTimeAsync(60_000);
            expect(check).toHaveBeenCalledTimes(3);
        }
    );

    it('never makes a subscribe wait on a termination its own onSubscribe awaits', async () => {
        let terminate = true;
        const onUnsubscribe = vi.fn();
        const store = new InMemoryWebhookSubscriptionStore();
        const { events } = replica({ webhookStore: store });
        const handle = events.registerEvent('e', {
            emitOnly: true,
            payloadSchema: P,
            onSubscribe: async ctx => {
                if (terminate) await handle.terminate(revoked(), { subscriptionId: ctx.subscriptionId });
            },
            onUnsubscribe
        });
        const alice = client(events);
        expect(errorOf(await alice.subscribe())).toEqual(REVOKED);
        expect(await stored(store)).toEqual([]);
        expect(onUnsubscribe).toHaveBeenCalledOnce();
        // Nothing is left holding the line for this subscription.
        terminate = false;
        expect(subscribed(await alice.subscribe()).id).toMatch(SUB_ID);
    });

    it.each(['get', 'put'] as const)('lets no refresh store a record that a termination ended during its %s', async method => {
        const onUnsubscribe = vi.fn();
        const store = new GatedStore();
        const { events, post } = replica({ webhookStore: store });
        const handle = events.registerEvent('e', { emitOnly: true, payloadSchema: P, onUnsubscribe });
        const alice = client(events);
        const { id } = subscribed(await alice.subscribe());

        const gate = store.hold(method);
        const refresh = alice.subscribe();
        await gate.reached;
        await handle.terminate(revoked());
        gate.release();
        expect(errorOf(await refresh)).toEqual(REVOKED);
        expect(await store.get(id)).toBeUndefined();
        expect(onUnsubscribe).toHaveBeenCalledOnce();
        await post.until(2);
        expect(bodyOf(post.requests[1]!)).toEqual({ type: 'terminated', error: REVOKED });

        // The next subscribe starts afresh.
        subscribed(await alice.subscribe());
        expect(await store.get(id)).toBeDefined();
    });

    it('refuses a refresh that arrives while a termination deletes the subscription', async () => {
        vi.useRealTimers();
        const onSubscribe = vi.fn();
        const store = new InMemoryWebhookSubscriptionStore();
        const { events } = replica({ webhookStore: store });
        const handle = events.registerEvent('e', { emitOnly: true, payloadSchema: P, onSubscribe });
        const { id } = subscribed(await client(events).subscribe());
        onSubscribe.mockRejectedValue(revoked());
        const remove = store.delete.bind(store);
        vi.spyOn(store, 'delete').mockImplementationOnce(key => new Promise(resolve => setTimeout(() => resolve(remove(key)), 100)));
        const terminating = handle.terminate(revoked(), { subscriptionId: id });
        expect(errorOf(await client(events).subscribe())).toEqual(REVOKED);
        await terminating;
        expect(await stored(store)).toEqual([]);
    });

    it('lets a refresh finish a termination whose store call never settles, once', async () => {
        const store = new InMemoryWebhookSubscriptionStore();
        const { events } = replica({ webhookStore: store });
        const handle = events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        const { id } = subscribed(await client(events).subscribe());
        vi.spyOn(store, 'delete').mockImplementationOnce(() => new Promise(() => {}));
        void handle.terminate(revoked(), { subscriptionId: id });
        expect(errorOf(await client(events).subscribe())).toEqual(REVOKED);
        expect(await stored(store)).toEqual([]);
        expect(subscribed(await client(events).subscribe()).id).toBe(id);
    });

    it('fails a create that a termination reaches while it writes, storing nothing', async () => {
        const onUnsubscribe = vi.fn();
        const store = new GatedStore();
        const { events, post, hook } = replica({ webhookStore: store });
        const handle = events.registerEvent('e', { emitOnly: true, payloadSchema: P, onUnsubscribe });
        const gate = store.hold('put');
        const creating = client(events).subscribe();
        await gate.reached;
        await handle.terminate(revoked());
        gate.release();
        expect(errorOf(await creating)).toEqual(REVOKED);
        expect(await stored(store)).toEqual([]);
        expect(onUnsubscribe).toHaveBeenCalledOnce();
        expect(hook.state()).toMatchObject({ webhookSubscriptions: 0, webhookExpiryTimers: 0 });
        await settle();
        expect(post.deliveries()).toEqual([]);
    });

    it('fails a create that a termination reaches during onSubscribe, storing nothing', async () => {
        let release!: () => void;
        let reached!: () => void;
        const arrived = new Promise<void>(resolve => (reached = resolve));
        const onUnsubscribe = vi.fn();
        const store = new InMemoryWebhookSubscriptionStore();
        const { events } = replica({ webhookStore: store });
        const handle = events.registerEvent('e', {
            emitOnly: true,
            payloadSchema: P,
            onSubscribe: () =>
                new Promise<void>(resolve => {
                    release = resolve;
                    reached();
                }),
            onUnsubscribe
        });
        const creating = client(events).subscribe();
        await arrived;
        await handle.terminate(revoked());
        release();
        expect(errorOf(await creating)).toEqual(REVOKED);
        expect(await stored(store)).toEqual([]);
        expect(onUnsubscribe).toHaveBeenCalledOnce();
    });
});

describe('webhookRetryDelaysMs', () => {
    // A receiver that answers every POST but a verification with 503, noting when each arrived on the fake clock.
    function failing() {
        const sentAt: number[] = [];
        const respond = echo(() => {
            sentAt.push(Date.now());
            return { status: 503, body: '' };
        });
        return { sentAt, respond };
    }

    const abandoned = (attempts: number) =>
        expect.objectContaining({ message: expect.stringMatching(new RegExp(`abandoned event .* after ${attempts} failed attempts`)) });

    it('waits out each configured delay, keeping the webhook-id, then abandons the event', async () => {
        const onerror = vi.fn();
        const { sentAt, respond } = failing();
        const { events, post } = replica({ webhookRetryDelaysMs: [100, 200], onerror, respond });
        const handle = events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        subscribed(await client(events).subscribe());
        await handle.emit({ data: { n: 1 } });
        await post.until(2);
        for (const [index, delay] of [100, 200].entries()) {
            await settle();
            await vi.advanceTimersByTimeAsync(delay - 1);
            expect(post.deliveries()).toHaveLength(index + 1);
            await vi.advanceTimersByTimeAsync(1);
            await post.until(index + 3);
        }
        await settle();

        expect(sentAt.map(at => at - sentAt[0]!)).toEqual([0, 100, 300]);
        expect(new Set(post.deliveries().map(request => request.headers['webhook-id'])).size).toBe(1);
        expect(onerror).toHaveBeenCalledExactlyOnceWith(abandoned(3));
    });

    it('times a terminated body on the same schedule', async () => {
        const { sentAt, respond } = failing();
        const { events, post } = replica({ webhookRetryDelaysMs: [100], respond });
        const handle = events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        subscribed(await client(events).subscribe());
        await handle.terminate(new EventsError('notFound', 'gone'));
        await post.until(2);
        await settle();
        await vi.advanceTimersByTimeAsync(99);
        expect(post.deliveries()).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1);
        await post.until(3);
        await settle();

        expect(post.deliveries().map(request => bodyOf(request).type)).toEqual(['terminated', 'terminated']);
        expect(sentAt.map(at => at - sentAt[0]!)).toEqual([0, 100]);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('makes one attempt with an empty schedule', async () => {
        const onerror = vi.fn();
        const { respond } = failing();
        const { events, post } = replica({ webhookRetryDelaysMs: [], onerror, respond });
        const handle = events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        subscribed(await client(events).subscribe());
        await handle.emit({ data: { n: 1 } });
        await post.until(2);
        await settle();

        expect(post.deliveries()).toHaveLength(1);
        expect(onerror).toHaveBeenCalledExactlyOnceWith(abandoned(1));
    });

    it('keeps the schedule it was given when the array changes later', async () => {
        const onerror = vi.fn();
        const { respond } = failing();
        const delays = [100];
        const { events, post } = replica({ webhookRetryDelaysMs: delays, onerror, respond });
        delays.push(1);
        const handle = events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        subscribed(await client(events).subscribe());
        await handle.emit({ data: { n: 1 } });
        await post.until(2);
        await settle();
        await vi.advanceTimersByTimeAsync(100);
        await post.until(3);
        await settle();

        expect(post.deliveries()).toHaveLength(2);
        expect(onerror).toHaveBeenCalledExactlyOnceWith(abandoned(2));
    });

    it('rejects a delay that is not a whole number from 1 to 2147483647', () => {
        const message = 'webhookRetryDelaysMs must be an array of whole numbers from 1 to 2147483647';
        for (const value of [[0], [-1], [1.5], [Number.NaN], [2 ** 31], '5000']) {
            expect(() => replica({ webhookRetryDelaysMs: value as number[] })).toThrow(new TypeError(message));
        }
        expect(() => replica({ webhookRetryDelaysMs: [] })).not.toThrow();
        expect(() => replica({ webhookRetryDelaysMs: [2 ** 31 - 1] })).not.toThrow();
    });
});

describe('settled()', () => {
    // Echoes a verification challenge and holds every other POST until answer() acknowledges the oldest one held.
    function holding() {
        const held: Array<() => void> = [];
        const respond: Respond = request =>
            isVerification(request) ? echo()(request) : new Promise(resolve => held.push(() => resolve({ status: 200, body: '' })));
        return { respond, answer: () => held.shift()!() };
    }

    // Calls settled() and notes when it resolves, so a test can tell it still waits.
    function settling(events: EventsExtension): { readonly done: Promise<void>; resolved(): boolean } {
        let resolved = false;
        const done = events.settled().then(() => {
            resolved = true;
        });
        return { done, resolved: () => resolved };
    }

    it('resolves only once the event and the gap envelope of a process started later are acknowledged', async () => {
        const store = new InMemoryWebhookSubscriptionStore();
        const a = replica({ webhookStore: store });
        a.events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        subscribed(await client(a.events).subscribe());
        // B starts after the subscription was created, so a gap envelope follows its first acknowledged delivery.
        await vi.advanceTimersByTimeAsync(1000);
        const held = holding();
        const b = replica({ webhookStore: store, respond: held.respond });
        const handle = b.events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        await handle.emit({ data: { n: 1 } });
        const waiting = settling(b.events);
        await b.post.until(1);
        await settle();
        expect(waiting.resolved()).toBe(false);

        held.answer();
        await b.post.until(2);
        await settle();
        expect(waiting.resolved()).toBe(false);

        held.answer();
        await waiting.done;
        expect(b.post.deliveries().map(request => bodyOf(request).type ?? 'event')).toEqual(['event', 'gap']);
    });

    it('waits for the store read of the fan-out pass', async () => {
        const store = new GatedStore();
        const { events, post } = replica({ webhookStore: store });
        const handle = events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        subscribed(await client(events).subscribe());
        const listing = store.hold('listByName');
        await handle.emit({ data: { n: 1 } });
        await listing.reached;
        const waiting = settling(events);
        await settle();
        expect(waiting.resolved()).toBe(false);

        listing.release();
        await waiting.done;
        expect(post.deliveries()).toHaveLength(1);
    });

    it('waits out a retry', async () => {
        let refused = false;
        const respond = echo(() => {
            const status = refused ? 200 : 503;
            refused = true;
            return { status, body: '' };
        });
        const { events, post } = replica({ webhookRetryDelaysMs: [100], respond });
        const handle = events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        subscribed(await client(events).subscribe());
        await handle.emit({ data: { n: 1 } });
        const waiting = settling(events);
        await post.until(2);
        await settle();
        await vi.advanceTimersByTimeAsync(99);
        expect(waiting.resolved()).toBe(false);

        await vi.advanceTimersByTimeAsync(1);
        await waiting.done;
        expect(post.deliveries()).toHaveLength(2);
    });

    it('does not wait on messages held for a suspended subscription', async () => {
        const respond = echo(() => ({ status: 503, body: '' }));
        const { events, post } = replica({ webhookRetryDelaysMs: [], onerror: vi.fn(), respond });
        const handle = events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        subscribed(await client(events).subscribe());
        // 100 attempts, every one failed, suspend delivery.
        for (let n = 1; n <= 100; n++) await handle.emit({ data: { n } });
        await events.settled();
        expect(post.deliveries()).toHaveLength(100);

        await handle.emit({ data: { n: 101 } });
        await events.settled();
        expect(post.deliveries()).toHaveLength(100);
    });

    it('rejects with the signal reason when it aborts first, and at once for an aborted signal', async () => {
        const respond: Respond = request => (isVerification(request) ? echo()(request) : new Promise<never>(() => {}));
        const { events, post } = replica({ respond });
        const handle = events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        subscribed(await client(events).subscribe());
        await handle.emit({ data: { n: 1 } });
        await post.until(2);
        const controller = new AbortController();
        const waiting = events.settled({ signal: controller.signal });
        await settle();
        const deadline = new Error('deadline');
        controller.abort(deadline);
        await expect(waiting).rejects.toBe(deadline);

        const reason = new Error('aborted already');
        await expect(events.settled({ signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
    });

    it('resolves at once without webhook delivery', async () => {
        await expect(new EventsExtension().settled()).resolves.toBeUndefined();
        const { events } = replica();
        events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        subscribed(await client(events).subscribe());
        await expect(events.settled()).resolves.toBeUndefined();
    });

    it('waits for an emit made while it waits', async () => {
        const store = new GatedStore();
        const held = holding();
        const { events, post } = replica({ webhookStore: store, respond: held.respond });
        const handle = events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        subscribed(await client(events).subscribe());
        await handle.emit({ data: { n: 1 } });
        await post.until(2);
        const waiting = settling(events);
        // The second emit's store read waits until the first POST is answered, so the engine is idle meanwhile.
        const listing = store.hold('listByName');
        await handle.emit({ data: { n: 2 } });
        await listing.reached;
        held.answer();
        await settle();
        expect(waiting.resolved()).toBe(false);

        listing.release();
        await post.until(3);
        await settle();
        expect(waiting.resolved()).toBe(false);

        held.answer();
        await waiting.done;
        expect(post.deliveries()).toHaveLength(2);
    });

    it('resolves when a fan-out pass fails to read the store', async () => {
        const store = new FlakyStore();
        const onerror = vi.fn();
        const { events } = replica({ webhookStore: store, onerror });
        const handle = events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        subscribed(await client(events).subscribe());
        store.fail(3, 0);
        await handle.emit({ data: { n: 1 } });
        const waiting = settling(events);
        // The pass lists again after 100 ms and 200 ms, then gives up.
        await vi.advanceTimersByTimeAsync(299);
        expect(waiting.resolved()).toBe(false);

        await vi.advanceTimersByTimeAsync(1);
        await waiting.done;
        expect(store.listings).toBe(3);
        expect(onerror).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: 'store unavailable' }));
    });

    it('resolves two concurrent calls', async () => {
        const held = holding();
        const { events, post } = replica({ respond: held.respond });
        const handle = events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        subscribed(await client(events).subscribe());
        await handle.emit({ data: { n: 1 } });
        await post.until(2);
        const [first, second] = [settling(events), settling(events)];
        await settle();
        expect([first.resolved(), second.resolved()]).toEqual([false, false]);

        held.answer();
        await Promise.all([first.done, second.done]);
    });

    it('resolves once the subscription whose POST it waits on is unsubscribed, or the process restarts', async () => {
        for (const drop of ['unsubscribe', 'restart'] as const) {
            const respond: Respond = request => (isVerification(request) ? echo()(request) : new Promise<never>(() => {}));
            const { events, post, hook } = replica({ respond });
            const handle = events.registerEvent('e', { emitOnly: true, payloadSchema: P });
            const alice = client(events);
            subscribed(await alice.subscribe());
            await handle.emit({ data: { n: 1 } });
            await post.until(2);
            const waiting = settling(events);
            await settle();
            expect(waiting.resolved()).toBe(false);

            if (drop === 'unsubscribe') resultOf(await alice.unsubscribe());
            else hook.restart();
            await waiting.done;
        }
    });

    it('does not deadlock when onSubscribe awaits it', async () => {
        let waited = false;
        const { events } = replica();
        const onSubscribe = async (): Promise<void> => {
            await events.settled();
            waited = true;
        };
        events.registerEvent('e', { emitOnly: true, payloadSchema: P, onSubscribe });
        const { id } = subscribed(await client(events).subscribe());
        expect(id).toMatch(SUB_ID);
        expect(waited).toBe(true);
    });
});

describe('webhookRetryQueue and redeliver()', () => {
    // Echoes a verification challenge, answers the first `refusals` other POSTs with 503 and the rest with 200.
    function refusing(refusals = Number.POSITIVE_INFINITY): Respond {
        let refused = 0;
        return echo(() => (refused++ < refusals ? { status: 503, body: '' } : { status: 200, body: '' }));
    }

    // A queue that records each redelivery it is given.
    function recording() {
        const redeliveries: WebhookRedelivery[] = [];
        const webhookRetryQueue = (redelivery: WebhookRedelivery): Promise<void> => {
            redeliveries.push(redelivery);
            return Promise.resolve();
        };
        return { redeliveries, webhookRetryQueue };
    }

    // A replica with a recording queue and a type without replay, whose first event POST was refused and handed off.
    async function handedOff(options: Partial<EventsOptions> & { respond?: Respond } = {}) {
        const store = new InMemoryWebhookSubscriptionStore();
        const onerror = vi.fn();
        const { redeliveries, webhookRetryQueue } = recording();
        const a = replica({
            webhookStore: store,
            webhookRetryDelaysMs: [100],
            webhookRetryQueue,
            onerror,
            respond: refusing(),
            ...options
        });
        const handle = a.events.registerEvent('e', { emitOnly: true, replay: false, payloadSchema: P });
        const { id } = subscribed(await client(a.events).subscribe());
        await handle.emit({ eventId: 'evt_1', data: { n: 1 } });
        await a.post.until(2);
        await settle();
        return { ...a, store, id, onerror, redeliveries };
    }

    it('hands a failed POST of a type without replay to the queue', async () => {
        const { post, store, id, onerror, redeliveries } = await handedOff();
        const [record] = await stored(store);
        const [failed] = post.deliveries();
        expect(redeliveries).toEqual([
            {
                subscriptionId: id,
                createdAt: record!.createdAt,
                webhookId: failed!.headers['webhook-id'],
                body: failed!.body,
                attempts: 1,
                delayMs: 100
            }
        ]);

        await vi.advanceTimersByTimeAsync(100);
        expect(post.deliveries()).toHaveLength(1);
        expect(onerror).not.toHaveBeenCalled();
    });

    it('keeps in-process retries for a type with replay', async () => {
        const { redeliveries, webhookRetryQueue } = recording();
        const { events, post } = replica({ webhookRetryDelaysMs: [100], webhookRetryQueue, respond: refusing(1) });
        const handle = events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        subscribed(await client(events).subscribe());
        await handle.emit({ data: { n: 1 } });
        await post.until(2);
        await settle();
        await vi.advanceTimersByTimeAsync(99);
        expect(post.deliveries()).toHaveLength(1);

        await vi.advanceTimersByTimeAsync(1);
        await post.until(3);
        const [first, second] = post.deliveries();
        expect(second!.headers['webhook-id']).toBe(first!.headers['webhook-id']);
        expect(redeliveries).toEqual([]);
    });

    it('redeliver() posts the same webhook-id and body with a fresh signature from another process', async () => {
        const { post, store, id, redeliveries } = await handedOff();
        const b = replica({ webhookStore: store });
        await vi.advanceTimersByTimeAsync(5000);
        await b.events.redeliver(redeliveries[0]!);

        const [failed] = post.deliveries();
        expect(b.post.requests).toHaveLength(1);
        const [again] = b.post.requests;
        expect(again!.headers).toMatchObject({ 'webhook-id': failed!.headers['webhook-id'], 'X-MCP-Subscription-Id': id });
        expect(again!.body).toBe(failed!.body);
        expect(Number(again!.headers['webhook-timestamp'])).toBeGreaterThan(Number(failed!.headers['webhook-timestamp']));
        expect(await verifies(again!, SECRET)).toBe(true);
    });

    it('redeliver() hands a failed attempt back, then abandons after the schedule', async () => {
        const { events, post, onerror, redeliveries } = await handedOff({ webhookRetryDelaysMs: [100, 200] });
        expect(redeliveries).toEqual([expect.objectContaining({ attempts: 1, delayMs: 100 })]);
        await events.redeliver(redeliveries[0]!);
        expect(redeliveries[1]).toEqual({ ...redeliveries[0], attempts: 2, delayMs: 200 });
        expect(onerror).not.toHaveBeenCalled();

        await events.redeliver(redeliveries[1]!);
        expect(redeliveries).toHaveLength(2);
        expect(post.deliveries()).toHaveLength(3);
        expect(onerror).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ message: expect.stringMatching(/: abandoned event evt_1 after 3 failed attempts$/) })
        );
    });

    it('redeliver() reports a 413 and hands nothing back', async () => {
        let status = 503;
        const { events, onerror, redeliveries } = await handedOff({ respond: echo(() => ({ status, body: '' })) });
        status = 413;
        await events.redeliver(redeliveries[0]!);

        expect(redeliveries).toHaveLength(1);
        expect(onerror).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: expect.stringMatching(/event evt_1.*413/) }));
    });

    it('redeliver() drops a redelivery whose subscription is gone, expired or created again', async () => {
        const { events, post, store, id, onerror, redeliveries } = await handedOff();
        const [record] = await stored(store);
        const changes = [
            () => store.put({ ...record!, createdAt: record!.createdAt + 1 }),
            () => store.put({ ...record!, expiresAt: Date.now() }),
            () => store.delete(id)
        ];
        for (const change of changes) {
            await change();
            await events.redeliver(redeliveries[0]!);
        }

        expect(post.deliveries()).toHaveLength(1);
        expect(redeliveries).toHaveLength(1);
        expect(onerror).not.toHaveBeenCalled();
    });

    it('a hand-off the queue rejects is reported and retried in process', async () => {
        const refusal = new Error('queue unavailable');
        const queues = [
            () => Promise.reject(refusal),
            () => {
                throw refusal;
            }
        ];
        for (const webhookRetryQueue of queues) {
            const onerror = vi.fn();
            const { events, post } = replica({ webhookRetryDelaysMs: [100], webhookRetryQueue, onerror, respond: refusing(1) });
            const handle = events.registerEvent('e', { emitOnly: true, replay: false, payloadSchema: P });
            subscribed(await client(events).subscribe());
            await handle.emit({ data: { n: 1 } });
            await post.until(2);
            await settle();
            expect(onerror).toHaveBeenCalledExactlyOnceWith(refusal);
            await vi.advanceTimersByTimeAsync(99);
            expect(post.deliveries()).toHaveLength(1);

            await vi.advanceTimersByTimeAsync(1);
            await post.until(3);
            await events.settled();
            const [first, second] = post.deliveries();
            expect([second!.headers['webhook-id'], second!.body]).toEqual([first!.headers['webhook-id'], first!.body]);
            expect(onerror).toHaveBeenCalledOnce();
        }
    });

    it('caps in-process fallback redeliveries when the queue keeps rejecting', async () => {
        const onerror = vi.fn();
        let most = 0;
        let sent = 0;
        const answers = new Map<number, () => void>();
        // Every tenth event is acknowledged, so 90 % fail, which suspends nothing. From the 10 000th POST on, where the cap can be reached, each notes the timers armed: one per redelivery waiting in process, and the expiry timer.
        const respond: Respond = request => {
            if (isVerification(request)) return echo()(request);
            sent += 1;
            if (sent >= 10_000) most = Math.max(most, vi.getTimerCount());
            const { n } = bodyOf(request).data as { n: number };
            return new Promise(resolve => answers.set(n, () => resolve({ status: n % 10 === 0 ? 200 : 503, body: '' })));
        };
        const webhookRetryQueue = (): Promise<void> => Promise.reject(new Error('queue unavailable'));
        const { events, post } = replica({ webhookRetryDelaysMs: [100], webhookRetryQueue, onerror, respond });
        const handle = events.registerEvent('e', { emitOnly: true, replay: false, payloadSchema: P });
        const { id } = subscribed(await client(events).subscribe());
        // 10 001 of them fail: one more than the 10 000 messages a subscription holds. Ten at a time, the most it has in flight, each ten answered before the next, so none waits for a slot.
        for (let n = 1; n <= 11_112; n++) {
            await handle.emit({ eventId: `evt_${n}`, data: { n } });
            if (n % 10 !== 0 && n !== 11_112) continue;
            await post.until(n + 1);
            // A batch's POSTs reach the sender as their signatures finish, in any order; answered in emit order, their redeliveries wait oldest first.
            for (const emitted of [...answers.keys()].sort((a, b) => a - b)) answers.get(emitted)!();
            answers.clear();
            await settle();
        }

        expect(most).toBeLessThanOrEqual(10_001);
        expect(vi.getTimerCount()).toBe(10_001);
        const abandoned = onerror.mock.calls.map(([error]) => (error as Error).message).filter(message => message.includes('abandoned'));
        expect(abandoned).toEqual([
            `webhook subscription ${id}: abandoned event evt_1 past the 10000 messages it holds waiting, retrying or parked`
        ]);
    }, 30_000);

    it('a restart drops a redelivery waiting in process', async () => {
        const onerror = vi.fn();
        const webhookRetryQueue = (): Promise<void> => Promise.reject(new Error('queue unavailable'));
        const { events, post, hook } = replica({ webhookRetryDelaysMs: [100], webhookRetryQueue, onerror, respond: refusing(1) });
        const handle = events.registerEvent('e', { emitOnly: true, replay: false, payloadSchema: P });
        subscribed(await client(events).subscribe());
        await handle.emit({ data: { n: 1 } });
        await post.until(2);
        await settle();
        hook.restart();
        await events.settled();

        await vi.advanceTimersByTimeAsync(100);
        expect(post.deliveries()).toHaveLength(1);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('settled() waits for the hand-off', async () => {
        let accept!: () => void;
        const webhookRetryQueue = (): Promise<void> => new Promise(resolve => (accept = resolve));
        const { events, post } = replica({ webhookRetryDelaysMs: [100], webhookRetryQueue, respond: refusing() });
        const handle = events.registerEvent('e', { emitOnly: true, replay: false, payloadSchema: P });
        subscribed(await client(events).subscribe());
        await handle.emit({ data: { n: 1 } });
        let resolved = false;
        const done = events.settled().then(() => {
            resolved = true;
        });
        await post.until(2);
        await settle();
        expect(resolved).toBe(false);

        accept();
        await done;
        expect(post.deliveries()).toHaveLength(1);
    });

    it('redeliver() signs with the current secret after a rotation', async () => {
        const { events, post, redeliveries } = await handedOff({ respond: refusing(1) });
        const rotated = generateWebhookSecret();
        subscribed(await client(events).subscribe({ secret: rotated }));
        await events.redeliver(redeliveries[0]!);
        const [, again] = post.deliveries();
        expect(await verifies(again!, rotated)).toBe(true);
        expect(await verifies(again!, SECRET)).toBe(true);

        // Once the grace window has passed, only the new secret signs.
        await vi.advanceTimersByTimeAsync(300_000);
        await events.redeliver(redeliveries[0]!);
        const late = post.deliveries()[2];
        expect(await verifies(late!, rotated)).toBe(true);
        expect(await verifies(late!, SECRET)).toBe(false);
    });

    it('counts an event POST whose sender rejects as a refused connection: reported, recorded in the status and handed to the queue', async () => {
        const refusal = new Error('fetch failed');
        const respond: Respond = request => (isVerification(request) ? echo()(request) : Promise.reject(refusal));
        const { events, post, onerror, redeliveries } = await handedOff({ respond });
        expect(onerror).toHaveBeenCalledExactlyOnceWith(refusal);
        const [failed] = post.deliveries();
        expect(redeliveries).toEqual([
            expect.objectContaining({ webhookId: failed!.headers['webhook-id'], body: failed!.body, attempts: 1, delayMs: 100 })
        ]);
        expect(subscribed(await client(events).subscribe()).deliveryStatus).toMatchObject({ lastError: 'connection_refused' });
    });

    it('redeliver() counts a sender that rejects as a failed attempt: reported, and handed back', async () => {
        const refusal = new Error('fetch failed');
        let rejecting = false;
        const respond: Respond = request =>
            isVerification(request) ? echo()(request) : rejecting ? Promise.reject(refusal) : { status: 503, body: '' };
        const { events, onerror, redeliveries } = await handedOff({ webhookRetryDelaysMs: [100, 200], respond });
        rejecting = true;
        await events.redeliver(redeliveries[0]!);
        expect(onerror).toHaveBeenCalledExactlyOnceWith(refusal);
        expect(redeliveries[1]).toEqual({ ...redeliveries[0], attempts: 2, delayMs: 200 });
    });

    it('does not hand a POST to the queue while delivery is suspended: it retries in process and parks', async () => {
        const { redeliveries, webhookRetryQueue } = recording();
        const respond = echo(() => ({ status: 503, body: '' }));
        const { events, post } = replica({ webhookRetryDelaysMs: [100], webhookRetryQueue, onerror: vi.fn(), respond });
        const handle = events.registerEvent('e', { emitOnly: true, replay: false, payloadSchema: P });
        const alice = client(events);
        subscribed(await alice.subscribe());
        // 100 attempts, every one failed, suspend delivery: the 100th failure comes once it is suspended.
        for (let n = 1; n <= 100; n++) await handle.emit({ data: { n } });
        await post.until(101);
        await settle();
        expect(redeliveries).toHaveLength(99);

        // Its retry reads the record and parks, without a POST, until a refresh resumes delivery.
        await vi.advanceTimersByTimeAsync(100);
        await events.settled();
        expect(post.deliveries()).toHaveLength(100);
        expect(subscribed(await alice.subscribe()).deliveryStatus).toMatchObject({ active: false });
        await post.until(102);
        expect(redeliveries).toHaveLength(99);
    });

    it("redeliver() rejects with the queue's error when it cannot hand the redelivery back, and makes no attempt in process", async () => {
        const { store, redeliveries } = await handedOff();
        const refusal = new Error('queue unavailable');
        const onerror = vi.fn();
        const b = replica({
            webhookStore: store,
            webhookRetryDelaysMs: [100, 100],
            webhookRetryQueue: () => Promise.reject(refusal),
            onerror,
            respond: echo(() => ({ status: 503, body: '' }))
        });
        await expect(b.events.redeliver(redeliveries[0]!)).rejects.toBe(refusal);
        await vi.advanceTimersByTimeAsync(1000);
        await b.events.settled();
        expect(b.post.requests).toHaveLength(1);
        expect(onerror).not.toHaveBeenCalled();
    });

    it('redeliver() rejects when recovery gives up on its hand-back, and makes no attempt in process', async () => {
        const { store, redeliveries } = await handedOff();
        const onerror = vi.fn();
        const b = replica({
            webhookStore: store,
            webhookRetryDelaysMs: [100, 100],
            // The request that called the queue ended before the call settled.
            webhookRetryQueue: () => new Promise<never>(() => {}),
            onerror,
            respond: echo(() => ({ status: 503, body: '' }))
        });
        const redelivering = b.events.redeliver(redeliveries[0]!);
        const outcome = redelivering.then(
            () => 'resolved',
            (error: unknown) => error
        );
        await b.post.until(1);
        await settle();
        await vi.advanceTimersByTimeAsync(61_000);
        await b.events.settled();
        expect(await outcome).toEqual(expect.objectContaining({ message: expect.stringMatching(/did not settle within 60000 ms$/) }));
        await vi.advanceTimersByTimeAsync(1000);
        expect(b.post.requests).toHaveLength(1);
        expect(onerror).not.toHaveBeenCalled();
    });

    it('redeliver() on a server without a queue makes the next attempt in process after delayMs', async () => {
        const { store, redeliveries } = await handedOff();
        const b = replica({ webhookStore: store, webhookRetryDelaysMs: [100, 100], respond: refusing(1) });
        await b.events.redeliver(redeliveries[0]!);
        await vi.advanceTimersByTimeAsync(99);
        expect(b.post.requests).toHaveLength(1);

        await vi.advanceTimersByTimeAsync(1);
        await b.post.until(2);
        await b.events.settled();
        const [first, second] = b.post.requests;
        expect([second!.headers['webhook-id'], second!.body]).toEqual([first!.headers['webhook-id'], first!.body]);
    });

    it('redeliver() rejects with TypeError a body over 262 144 bytes, or one that is not a JSON object with a string eventId, without a POST', async () => {
        const { events, post, redeliveries } = await handedOff({ respond: refusing(1) });
        const redelivery = redeliveries[0]!;
        const sent = post.requests.length;
        // `{"eventId":"evt_x","pad":"…"}` padded to the limit, and one byte over it.
        const padded = (bytes: number) => JSON.stringify({ eventId: 'evt_x', pad: 'x'.repeat(bytes - 28) });
        expect(new TextEncoder().encode(padded(262_144)).byteLength).toBe(262_144);
        for (const body of [padded(262_145), 'not json', '[]', '"evt_x"', 'null', '{}', '{"eventId":1}']) {
            await expect(events.redeliver({ ...redelivery, body })).rejects.toThrow(TypeError);
        }
        expect(post.requests).toHaveLength(sent);

        await events.redeliver({ ...redelivery, body: padded(262_144) });
        expect(post.requests).toHaveLength(sent + 1);
    });

    it('redeliver() needs webhook delivery', async () => {
        const redelivery: WebhookRedelivery = {
            subscriptionId: 'sub_x',
            createdAt: 0,
            webhookId: 'msg_x',
            body: '{"eventId":"evt_x"}',
            attempts: 1,
            delayMs: 100
        };
        await expect(new EventsExtension().redeliver(redelivery)).rejects.toThrow(new TypeError('webhook delivery is not configured'));

        // A redelivery whose fields have the wrong types, as a queue that mangled it would hand back.
        const { events, post } = replica();
        for (const wrong of [
            null,
            { ...redelivery, attempts: '1' },
            { ...redelivery, body: {} },
            { ...redelivery, createdAt: undefined }
        ]) {
            await expect(events.redeliver(wrong as unknown as WebhookRedelivery)).rejects.toThrow(TypeError);
        }
        expect(post.requests).toEqual([]);
    });
});

// Cloudflare Workers bind an AbortController to the request that made it, and drop a finished request's pending I/O and timers without settling them.
describe('work that outlives its request', () => {
    // Echoes a verification challenge, answers the first `refusals` event POSTs with 503 and the rest with 200.
    function refusing(refusals: number): Respond {
        let refused = 0;
        return echo(() => (refused++ < refusals ? { status: 503, body: '' } : { status: 200, body: '' }));
    }

    it('hands each send a signal made when the attempt starts', async () => {
        const sent: Array<{ readonly signal: AbortSignal; readonly aborted: boolean }> = [];
        const { events, post } = replica({
            respond: request => {
                sent.push({ signal: request.signal, aborted: request.signal.aborted });
                return echo()(request);
            }
        });
        const handle = events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        subscribed(await client(events).subscribe());
        await handle.emit({ data: { n: 1 } });
        await handle.emit({ data: { n: 2 } });
        await post.until(3);
        await settle();

        expect(sent.map(({ aborted }) => aborted)).toEqual([false, false, false]);
        expect(new Set(sent.map(({ signal }) => signal)).size).toBe(3);
    });

    it("ending a subscription does not throw when an attempt's controller cannot be aborted", async () => {
        const answers: Array<(outcome: WebhookSendOutcome) => void> = [];
        const onerror = vi.fn();
        const { events, post } = replica({
            onerror,
            respond: request => (isVerification(request) ? echo()(request) : new Promise(resolve => answers.push(resolve)))
        });
        let hookSignal: AbortSignal | undefined;
        const handle = events.registerEvent('e', {
            emitOnly: true,
            payloadSchema: P,
            onSubscribe: ctx => {
                hookSignal = ctx.signal;
            }
        });
        const alice = client(events);
        subscribed(await alice.subscribe());
        await handle.emit({ data: { n: 1 } });
        await post.until(2);
        // The unsubscribe comes in a later request, where the POST's controller and the hooks' one throw as Cloudflare Workers make them.
        const foreign = new Set([post.requests[1]!.signal, hookSignal]);
        const abort = AbortController.prototype.abort;
        let thrown = 0;
        const spy = vi.spyOn(AbortController.prototype, 'abort').mockImplementation(function (this: AbortController, reason?: unknown) {
            if (!foreign.has(this.signal)) return abort.call(this, reason);
            thrown += 1;
            throw new Error('Cannot perform I/O on behalf of a different request');
        });
        onTestFinished(() => spy.mockRestore());

        resultOf(await alice.unsubscribe());
        expect(thrown).toBe(2);
        answers[0]!({ status: 503, body: '' });
        await vi.advanceTimersByTimeAsync(600_000);
        expect(post.deliveries()).toHaveLength(1);
        expect(onerror).not.toHaveBeenCalled();
    });

    it('recovers a POST whose answer never comes', async () => {
        let attempts = 0;
        const respond: Respond = request => {
            if (isVerification(request)) return echo()(request);
            attempts += 1;
            return attempts === 1 ? new Promise<never>(() => {}) : { status: 200, body: '' };
        };
        const { events, post } = replica({ webhookRetryDelaysMs: [100], respond });
        const handle = events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        const alice = client(events);
        subscribed(await alice.subscribe());
        await handle.emit({ data: { n: 1 } });
        await post.until(2);
        // The request that sent the POST ended: the runtime dropped the POST and the request's timers.
        dropTimers();
        await vi.advanceTimersByTimeAsync(61_000);

        // The next use counts the first attempt as timed out, which frees its slot for the retry 100 ms later.
        let resolved = false;
        const done = events.settled().then(() => {
            resolved = true;
        });
        await settle();
        expect(resolved).toBe(false);
        expect(post.requests[1]!.signal.aborted).toBe(true);
        expect(subscribed(await alice.subscribe()).deliveryStatus).toMatchObject({ lastError: 'timeout' });
        await vi.advanceTimersByTimeAsync(100);
        await post.until(3);
        await done;
        const [first, second] = post.deliveries();
        expect(second!.headers['webhook-id']).toBe(first!.headers['webhook-id']);
        expect(subscribed(await alice.subscribe()).deliveryStatus).toMatchObject({ lastError: null });
    });

    it('retries an attempt stranded on its store read in process, without counting it against the receiver', async () => {
        const store = new GatedStore();
        const { events, post } = replica({ webhookStore: store, webhookRetryDelaysMs: [100, 100], respond: refusing(1) });
        const handle = events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        const alice = client(events);
        subscribed(await alice.subscribe());
        await handle.emit({ data: { n: 1 } });
        await post.until(2);
        await settle();
        // The retry reads the record first; the runtime dropped that read with the request that made it.
        const read = store.hold('get');
        await vi.advanceTimersByTimeAsync(100);
        await read.reached;
        await vi.advanceTimersByTimeAsync(61_000);

        // The next use retries it after the next wait; the receiver's last answer still stands.
        expect(subscribed(await alice.subscribe()).deliveryStatus).toMatchObject({ lastError: 'http_5xx' });
        await vi.advanceTimersByTimeAsync(100);
        await post.until(3);
        await events.settled();
        const [first, second] = post.deliveries();
        expect(second!.headers['webhook-id']).toBe(first!.headers['webhook-id']);
        read.release();
    });

    it('re-queues a retry whose timer never fired', async () => {
        const { events, post } = replica({ webhookRetryDelaysMs: [100], respond: refusing(1) });
        const handle = events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        subscribed(await client(events).subscribe());
        await handle.emit({ data: { n: 1 } });
        await post.until(2);
        await settle();
        // The runtime dropped the retry timer with the request that set it; the next use comes 2 s after it was due.
        dropTimers();
        await vi.advanceTimersByTimeAsync(2100);
        expect(post.deliveries()).toHaveLength(1);

        const done = events.settled();
        await post.until(3);
        await done;
        const [first, second] = post.deliveries();
        expect(second!.headers['webhook-id']).toBe(first!.headers['webhook-id']);
    });

    it('re-queues a retry more than 1 s late once, and its own timer does not send it again', async () => {
        const { events, post } = replica({ webhookRetryDelaysMs: [100], respond: refusing(1) });
        const handle = events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        subscribed(await client(events).subscribe());
        await handle.emit({ data: { n: 1 } });
        await post.until(2);
        await settle();
        // The clock moves 2.1 s while the retry timer does not fire, as in a blocked event loop.
        vi.setSystemTime(Date.now() + 2100);

        await events.settled();
        expect(post.deliveries()).toHaveLength(2);
        await vi.advanceTimersByTimeAsync(600_000);
        expect(post.deliveries()).toHaveLength(2);
    });

    it('drops a fan-out pass stranded on a store read, and the next pass reports a gap', async () => {
        const store = new GatedStore();
        const onerror = vi.fn();
        const { events, post } = replica({ webhookStore: store, onerror });
        const handle = events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        const alice = client(events);
        const { cursor: start } = subscribed(await alice.subscribe());
        // The runtime dropped the first pass's store read with the request that made it.
        const listing = store.hold('listByName');
        await handle.emit({ eventId: 'lost', data: { n: 1 } });
        await listing.reached;
        await vi.advanceTimersByTimeAsync(61_000);

        await handle.emit({ eventId: 'next', data: { n: 2 } });
        await post.until(3);
        await events.settled();
        const sent = post.deliveries().map(request => bodyOf(request));
        expect(sent.map(body => body.eventId ?? body.type)).toEqual(['next', 'gap']);
        const after = subscribed(await alice.subscribe({ cursor: start }));
        expect(after.truncated).toBe(false);
        expect(sent[1]).toEqual({ type: 'gap', cursor: after.cursor });
        expect(onerror).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ message: expect.stringMatching(/^webhook fan-out of 'e': /) })
        );

        // Its late completion delivers nothing.
        listing.release();
        await events.settled();
        expect(post.deliveries()).toHaveLength(2);
    });

    it('sends no gap, and refreshes answer truncated: false, for a type without replay after a pass failed for good or was stranded', async () => {
        const flaky = new FlakyStore();
        const failed = replica({ webhookStore: flaky, onerror: vi.fn() });
        const first = failed.events.registerEvent('e', { emitOnly: true, replay: false, payloadSchema: P });
        const alice = client(failed.events);
        subscribed(await alice.subscribe());
        // The pass lists three times, 100 ms and 200 ms apart, then fails for good.
        flaky.fail(3, 0);
        await first.emit({ eventId: 'lost', data: { n: 1 } });
        await vi.advanceTimersByTimeAsync(300);
        await first.emit({ eventId: 'next', data: { n: 2 } });
        await failed.events.settled();
        expect(failed.post.deliveries().map(request => bodyOf(request).eventId ?? bodyOf(request).type)).toEqual(['next']);
        expect(subscribed(await alice.subscribe()).truncated).toBe(false);

        const gated = new GatedStore();
        const stranded = replica({ webhookStore: gated, onerror: vi.fn() });
        const second = stranded.events.registerEvent('e', { emitOnly: true, replay: false, payloadSchema: P });
        const bob = client(stranded.events);
        subscribed(await bob.subscribe());
        const listing = gated.hold('listByName');
        await second.emit({ eventId: 'lost', data: { n: 1 } });
        await listing.reached;
        await vi.advanceTimersByTimeAsync(61_000);
        await second.emit({ eventId: 'next', data: { n: 2 } });
        await stranded.events.settled();
        expect(stranded.post.deliveries().map(request => bodyOf(request).eventId ?? bodyOf(request).type)).toEqual(['next']);
        expect(subscribed(await bob.subscribe()).truncated).toBe(false);
    });

    it("drops a subscribe's replay stranded on its store write, so the type's next pass runs, and that subscription gets a gap for the replay", async () => {
        const store = new GatedStore();
        const onerror = vi.fn();
        const { events, post } = replica({ webhookStore: store, onerror });
        const handle = events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        const alice = client(events);
        const { cursor: start } = subscribed(await alice.subscribe());
        await handle.emit({ eventId: 'first', data: { n: 1 } });
        await events.settled();
        // Bob's replay holds `first`; the runtime dropped its store write with the request that made it.
        const write = store.hold('put');
        const bobs = alice.subscribe({ url: OTHER_HOOK, cursor: start });
        await write.reached;
        await vi.advanceTimersByTimeAsync(61_000);

        await handle.emit({ eventId: 'next', data: { n: 2 } });
        await events.settled();
        const to = (url: string) =>
            post
                .deliveries()
                .filter(request => request.url === url)
                .map(request => bodyOf(request).eventId ?? bodyOf(request).type);
        expect(to(HOOK)).toEqual(['first', 'next']);
        expect(onerror.mock.calls.map(([error]) => (error as Error).message)).toEqual([
            expect.stringMatching(/^webhook subscription sub_[\w-]+: gave up on an events\/subscribe request unanswered for 60000 ms$/),
            expect.stringMatching(/^webhook fan-out of 'e': gave up on the replay of subscription /)
        ]);

        // Its late completion delivers no replay; the next acknowledged event to it brings a gap.
        write.release();
        subscribed(await bobs);
        await handle.emit({ eventId: 'later', data: { n: 3 } });
        await events.settled();
        expect(to(OTHER_HOOK)).toEqual(['later', 'gap']);
    });

    it('does not touch work that is merely slow', async () => {
        const held: Array<(outcome: WebhookSendOutcome) => void> = [];
        const refused = refusing(1);
        const respond: Respond = request =>
            bodyOf(request).eventId === 'slow' ? new Promise(resolve => held.push(resolve)) : refused(request);
        const { events, post } = replica({ webhookRetryDelaysMs: [100], respond });
        const handle = events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        const alice = client(events);
        subscribed(await alice.subscribe());

        // A POST answered at 59 s, after a use just before, is not retried.
        await handle.emit({ eventId: 'slow', data: { n: 1 } });
        await post.until(2);
        await vi.advanceTimersByTimeAsync(59_000);
        expect(subscribed(await alice.subscribe()).deliveryStatus).toMatchObject({ lastError: null });
        held[0]!({ status: 200, body: '' });
        await events.settled();
        await vi.advanceTimersByTimeAsync(60_000);
        await events.settled();
        expect(post.deliveries()).toHaveLength(1);

        // A retry whose timer fires on time goes once, whatever use comes after.
        await handle.emit({ eventId: 'retried', data: { n: 2 } });
        await post.until(3);
        await settle();
        await vi.advanceTimersByTimeAsync(100);
        await post.until(4);
        await vi.advanceTimersByTimeAsync(2000);
        await events.settled();
        expect(post.deliveries().map(request => bodyOf(request).eventId)).toEqual(['slow', 'retried', 'retried']);
    });

    it('keeps a slow pass that is still making progress', async () => {
        const store = new SlowStore();
        const onerror = vi.fn();
        const { events, post } = replica({ webhookStore: store, onerror });
        const handle = events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        const alice = client(events);
        for (const url of [HOOK, OTHER_HOOK, 'https://third.example.com/hook']) subscribed(await alice.subscribe({ url }));
        // The listing yields one record every 30 s.
        store.pace = 30_000;
        await handle.emit({ eventId: 'evt', data: { n: 1 } });
        await vi.advanceTimersByTimeAsync(60_000);
        await post.until(5);

        // 75 s after the pass started, but 15 s after its last record, a use leaves it alone.
        await vi.advanceTimersByTimeAsync(15_000);
        const done = events.settled();
        await settle();
        await vi.advanceTimersByTimeAsync(15_000);
        await done;
        expect(post.deliveries().map(request => bodyOf(request).eventId)).toEqual(['evt', 'evt', 'evt']);
        expect(onerror).not.toHaveBeenCalled();
    });

    it('recovers a hand-off whose queue call never settles', async () => {
        const onerror = vi.fn();
        const { events, post } = replica({
            webhookRetryDelaysMs: [100],
            // The request that called the queue ended before the call settled.
            webhookRetryQueue: () => new Promise<never>(() => {}),
            onerror,
            respond: refusing(1)
        });
        const handle = events.registerEvent('e', { emitOnly: true, replay: false, payloadSchema: P });
        subscribed(await client(events).subscribe());
        await handle.emit({ eventId: 'evt_1', data: { n: 1 } });
        await post.until(2);
        await settle();
        await vi.advanceTimersByTimeAsync(61_000);

        // The next use treats the call as rejected: reported, then redelivered from this process after its 100 ms wait.
        const done = events.settled();
        await settle();
        expect(onerror).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ message: expect.stringMatching(/: the webhookRetryQueue call for event evt_1 did not settle/) })
        );
        await vi.advanceTimersByTimeAsync(100);
        await post.until(3);
        await done;
        const [first, second] = post.deliveries();
        expect([second!.headers['webhook-id'], second!.body]).toEqual([first!.headers['webhook-id'], first!.body]);
    });

    it('re-runs a fallback redelivery whose timer was dropped', async () => {
        const onerror = vi.fn();
        const refusal = new Error('queue unavailable');
        const { events, post } = replica({
            webhookRetryDelaysMs: [100],
            webhookRetryQueue: () => Promise.reject(refusal),
            onerror,
            respond: refusing(1)
        });
        const handle = events.registerEvent('e', { emitOnly: true, replay: false, payloadSchema: P });
        subscribed(await client(events).subscribe());
        await handle.emit({ data: { n: 1 } });
        await post.until(2);
        await settle();
        expect(onerror).toHaveBeenCalledExactlyOnceWith(refusal);
        // The runtime dropped the fallback's timer with the request that set it; the next use comes 2 s after it was due.
        dropTimers();
        await vi.advanceTimersByTimeAsync(2100);
        expect(post.deliveries()).toHaveLength(1);

        const done = events.settled();
        await post.until(3);
        await done;
        const [first, second] = post.deliveries();
        expect([second!.headers['webhook-id'], second!.body]).toEqual([first!.headers['webhook-id'], first!.body]);
        expect(onerror).toHaveBeenCalledOnce();
    });

    it('ends a fallback redelivery once its POST is answered, so a stranded queue call after it makes one more attempt', async () => {
        const onerror = vi.fn();
        const calls: WebhookRedelivery[] = [];
        // The first queue call rejects, the second never settles (its request ended), and any later one rejects.
        const webhookRetryQueue = (redelivery: WebhookRedelivery): Promise<void> => {
            calls.push(redelivery);
            return calls.length === 2 ? new Promise<never>(() => {}) : Promise.reject(new Error('queue unavailable'));
        };
        const { events, post } = replica({ webhookRetryDelaysMs: [100, 100], webhookRetryQueue, onerror, respond: refusing(2) });
        const handle = events.registerEvent('e', { emitOnly: true, replay: false, payloadSchema: P });
        subscribed(await client(events).subscribe());
        await handle.emit({ eventId: 'evt_1', data: { n: 1 } });
        await post.until(2);
        await settle();
        // The fallback this process makes after the rejected call is answered 503 and handed to the queue again.
        await vi.advanceTimersByTimeAsync(100);
        await post.until(3);
        await settle();
        expect(calls).toHaveLength(2);
        await vi.advanceTimersByTimeAsync(61_000);

        const done = events.settled();
        await settle();
        await vi.advanceTimersByTimeAsync(100);
        await post.until(4);
        await done;
        await settle();
        expect(post.deliveries()).toHaveLength(3);
        expect(calls).toHaveLength(2);
        expect(onerror.mock.calls.map(([error]) => (error as Error).message)).toEqual([
            'queue unavailable',
            expect.stringMatching(/: the webhookRetryQueue call for event evt_1 did not settle within 60000 ms$/)
        ]);
    });

    it('gives up on a fallback redelivery whose POST never answers', async () => {
        const onerror = vi.fn();
        let attempts = 0;
        const respond: Respond = request => {
            if (isVerification(request)) return echo()(request);
            attempts += 1;
            // The first attempt is refused; the redelivery this process makes is dropped with the request that sent it.
            return attempts === 1 ? { status: 503, body: '' } : new Promise<never>(() => {});
        };
        const { events, post } = replica({
            webhookRetryDelaysMs: [100],
            webhookRetryQueue: () => Promise.reject(new Error('queue unavailable')),
            onerror,
            respond
        });
        const handle = events.registerEvent('e', { emitOnly: true, replay: false, payloadSchema: P });
        subscribed(await client(events).subscribe());
        await handle.emit({ eventId: 'evt_1', data: { n: 1 } });
        await post.until(2);
        await settle();
        await vi.advanceTimersByTimeAsync(100);
        await post.until(3);
        await vi.advanceTimersByTimeAsync(61_000);

        // The next use counts it as a timed-out attempt; no wait is left, so the event is abandoned and settled() resolves.
        await events.settled();
        expect(post.requests[2]!.signal.aborted).toBe(true);
        expect(onerror.mock.calls.map(([error]) => (error as Error).message)).toEqual([
            'queue unavailable',
            expect.stringMatching(/: abandoned event evt_1 after 2 failed attempts$/)
        ]);
    });

    describe('a subscribe request cut off mid-request', () => {
        // A subscription whose refresh waits forever on its store write, as the runtime drops a request cut off mid-await; recovery gives up on it after 1 s.
        async function heldRefresh() {
            const onUnsubscribe = vi.fn();
            const onerror = vi.fn();
            const store = new GatedStore();
            const { events, post, hook } = replica({ webhookStore: store, onerror });
            hook.strandAfter(1000);
            const handle = events.registerEvent('e', { emitOnly: true, payloadSchema: P, onUnsubscribe });
            const alice = client(events);
            const { id } = subscribed(await alice.subscribe());
            const write = store.hold('put');
            const refresh = alice.subscribe();
            await write.reached;
            return { events, post, store, handle, alice, id, write, refresh, onUnsubscribe, onerror };
        }

        // A subscription whose refresh's next store write waits for the test before it writes and before it answers; recovery gives up on that refresh after 1 s.
        async function steppedRefresh() {
            const onUnsubscribe = vi.fn();
            const store = new SteppedStore();
            const { events, post, hook } = replica({ webhookStore: store, onerror: vi.fn() });
            hook.strandAfter(1000);
            const handle = events.registerEvent('e', { emitOnly: true, payloadSchema: P, onUnsubscribe });
            const alice = client(events);
            const { id } = subscribed(await alice.subscribe());
            const put = store.holdPut();
            const refresh = alice.subscribe();
            await put.reached;
            await vi.advanceTimersByTimeAsync(2000);
            return { post, store, handle, id, put, refresh, onUnsubscribe };
        }

        // Ids derive in microtasks, so a subscribe the test does not await is in flight before its next step; the real digest finishes on Node's thread pool, after the fake clock may have moved on.
        function deriveIdsInMicrotasks(): void {
            const digest = vi.spyOn(globalThis.crypto.subtle, 'digest').mockImplementation(
                async (_algorithm, data) =>
                    Uint8Array.from(
                        createHash('sha256')
                            .update(data as Uint8Array)
                            .digest()
                    ).buffer
            );
            onTestFinished(() => digest.mockRestore());
        }

        it('lets a termination end the subscription once recovery gives up on the refresh, and the refresh, should it resume, stores nothing', async () => {
            const { events, post, store, handle, id, write, refresh, onUnsubscribe, onerror } = await heldRefresh();
            await vi.advanceTimersByTimeAsync(2000);

            await handle.terminate(revoked(), { subscriptionId: id });
            expect(await store.get(id)).toBeUndefined();
            expect(onUnsubscribe).toHaveBeenCalledOnce();
            await post.until(2);
            expect(bodyOf(post.requests[1]!)).toEqual({ type: 'terminated', error: REVOKED });
            expect(onerror).toHaveBeenCalledExactlyOnceWith(
                expect.objectContaining({
                    message: `webhook subscription ${id}: gave up on an events/subscribe request unanswered for 1000 ms`
                })
            );

            // On Node.js the write may land after all: the refresh removes the record it brought back and answers with the termination.
            write.release();
            expect(errorOf(await refresh)).toEqual(REVOKED);
            expect(await store.get(id)).toBeUndefined();
            expect(onUnsubscribe).toHaveBeenCalledOnce();
            await events.settled();
            expect(post.deliveries()).toHaveLength(1);
        });

        it('applies a termination that reached the refresh before recovery gave up on it', async () => {
            const { events, post, store, handle, id, onUnsubscribe } = await heldRefresh();
            await handle.terminate(revoked(), { subscriptionId: id });
            // The refresh was to apply it.
            expect(await store.get(id)).toBeDefined();
            expect(onUnsubscribe).not.toHaveBeenCalled();

            await vi.advanceTimersByTimeAsync(2000);
            await events.settled();
            await post.until(2);
            await settle();
            expect(bodyOf(post.requests[1]!)).toEqual({ type: 'terminated', error: REVOKED });
            expect(await store.get(id)).toBeUndefined();
            expect(onUnsubscribe).toHaveBeenCalledOnce();
        });

        it('applies again a termination whose end, begun by recovery, its request dropped, and settled() waits for that end', async () => {
            const { events, post, store, handle, id, onUnsubscribe } = await heldRefresh();
            await handle.terminate(revoked(), { subscriptionId: id });
            await vi.advanceTimersByTimeAsync(2000);
            // An emit's recovery gives up on the refresh and ends the subscription; the runtime drops the end's store read with that request.
            store.hold('get');
            await handle.emit({ data: { n: 1 } });
            let resolved = false;
            const done = events.settled().then(() => (resolved = true));
            await settle();
            expect(resolved).toBe(false);
            expect(await store.get(id)).toBeDefined();

            // Past the stranded limit, the recovery settled() runs ends it again.
            await vi.advanceTimersByTimeAsync(2000);
            await done;
            expect(await store.get(id)).toBeUndefined();
            expect(onUnsubscribe).toHaveBeenCalledOnce();
            expect(post.deliveries().filter(request => bodyOf(request).type === 'terminated')).toHaveLength(1);
        });

        it('lets the onUnsubscribe of a termination recovery applies await settled()', async () => {
            const { events, post, handle, id, onUnsubscribe } = await heldRefresh();
            let inner = false;
            onUnsubscribe.mockImplementation(async () => {
                await events.settled();
                inner = true;
            });
            await handle.terminate(revoked(), { subscriptionId: id });
            await vi.advanceTimersByTimeAsync(2000);
            let outer = false;
            const done = events.settled().then(() => (outer = true));
            await post.until(2);
            // Both resolve while the fake clock moves at most 500 ms, well under the 1000 ms stranded limit.
            await vi.waitFor(() => expect({ inner, outer }).toEqual({ inner: true, outer: true }), { timeout: 500, interval: 10 });
            await done;
        });

        it('gives up on a termination recovery applies once its end makes no progress twice, so settled() resolves', async () => {
            const { events, store, handle, id, onUnsubscribe, onerror } = await heldRefresh();
            await handle.terminate(revoked(), { subscriptionId: id });
            await vi.advanceTimersByTimeAsync(2000);
            // The store never answers a read again.
            vi.spyOn(store, 'get').mockImplementation(() => new Promise(() => {}));
            let resolved = false;
            void events.settled().then(() => (resolved = true));
            await vi.advanceTimersByTimeAsync(3000);
            expect(resolved).toBe(false);
            await vi.advanceTimersByTimeAsync(2000);
            await settle();
            expect(resolved).toBe(true);
            expect(onUnsubscribe).not.toHaveBeenCalled();
            expect(onerror.mock.calls.map(([error]) => (error as Error).message)).toEqual([
                `webhook subscription ${id}: gave up on an events/subscribe request unanswered for 1000 ms`,
                `webhook subscription ${id}: gave up on a termination that recovery applied, after two attempts made no progress for 1000 ms`
            ]);
        });

        it('frees the maxSubscriptions place of a create once recovery gives up on it', async () => {
            const store = new GatedStore();
            const { events, hook } = replica({ webhookStore: store, maxSubscriptions: 1, onerror: vi.fn() });
            hook.strandAfter(1000);
            events.registerEvent('t', { payloadSchema: P, check: () => ({ events: [], cursor: 'c0' }) });
            const alice = client(events);
            const write = store.hold('put');
            void alice.subscribe({ name: 't' });
            await write.reached;
            expect(errorOf(await alice.subscribe({ name: 't', url: OTHER_HOOK }))).toMatchObject({ code: -32_025 });

            await vi.advanceTimersByTimeAsync(2000);
            expect(subscribed(await alice.subscribe({ name: 't', url: OTHER_HOOK })).id).toMatch(SUB_ID);
        });

        it('applies a termination at once while retries wait behind a refresh recovery gave up on', async () => {
            deriveIdsInMicrotasks();
            const { events, post, store, handle, alice, id, onUnsubscribe } = await heldRefresh();
            // The subscriber retries every 500 ms; each retry waits behind the held refresh, and recovery gives up on each in turn.
            const retry = async () => {
                await vi.advanceTimersByTimeAsync(500);
                void alice.subscribe();
            };
            for (let i = 0; i < 4; i++) await retry();
            await vi.advanceTimersByTimeAsync(200);
            await handle.terminate(revoked(), { subscriptionId: id });
            await handle.emit({ data: { n: 1 } });
            // The terminated POST signs off the fake clock: wait for it, or recovery gives up on it.
            await post.until(2);
            for (let i = 0; i < 4; i++) await retry();
            await events.settled();

            expect(await store.get(id)).toBeUndefined();
            expect(onUnsubscribe).toHaveBeenCalledOnce();
            expect(post.deliveries().map(request => bodyOf(request).type ?? 'event')).toEqual(['terminated']);
        });

        it('ends a subscription another replica created again while a retry told of an earlier end waited behind a refresh recovery gave up on', async () => {
            deriveIdsInMicrotasks();
            const store = new SteppedStore();
            const a = replica({ webhookStore: store, onerror: vi.fn() });
            const b = replica({ webhookStore: store });
            a.hook.strandAfter(1000);
            const onUnsubscribe = vi.fn();
            const onSubscribe = vi.fn();
            const handle = a.events.registerEvent('e', { emitOnly: true, payloadSchema: P, onUnsubscribe });
            b.events.registerEvent('e', { emitOnly: true, payloadSchema: P, onSubscribe });
            const alice = client(a.events);
            const { id } = subscribed(await alice.subscribe());
            // A refresh whose write waits for the test, and a retry behind it.
            const put = store.holdPut();
            const stuck = alice.subscribe();
            await put.reached;
            await vi.advanceTimersByTimeAsync(500);
            const retry = alice.subscribe();
            await vi.advanceTimersByTimeAsync(1600);
            await handle.terminate(revoked(), { subscriptionId: id });
            expect(onUnsubscribe).toHaveBeenCalledOnce();

            // The subscriber subscribes again through the other replica, then the stuck write fails and the retry runs.
            subscribed(await client(b.events).subscribe());
            expect(onSubscribe).toHaveBeenCalledOnce();
            put.fail();
            expect(errorOf(await stuck)).toMatchObject({ code: -32_603 });
            expect(errorOf(await retry)).toEqual(REVOKED);
            expect(await store.get(id)).toBeUndefined();
            expect(onUnsubscribe).toHaveBeenCalledTimes(2);
            await a.post.until(3);
            expect(a.post.deliveries().map(request => bodyOf(request).type)).toEqual(['terminated', 'terminated']);
        });

        it('lets a refresh that resumes end the subscription itself when the termination applied without it failed', async () => {
            const { post, store, handle, id, put, refresh, onUnsubscribe } = await steppedRefresh();
            store.failNextGet();
            await expect(handle.terminate(revoked(), { subscriptionId: id })).rejects.toThrow('store get failed');
            put.write();
            put.answer();
            expect(errorOf(await refresh)).toEqual(REVOKED);
            expect(await store.get(id)).toBeUndefined();
            expect(onUnsubscribe).toHaveBeenCalledOnce();
            await post.until(2);
            expect(post.deliveries().map(request => bodyOf(request).type)).toEqual(['terminated']);
        });

        it("lets a create that resumes after a termination ended its stored record run no second onUnsubscribe, nor stop that termination's retries", async () => {
            let terminations = 0;
            const respond = echo(() => (terminations++ === 0 ? { status: 503, body: '' } : { status: 200, body: '' }));
            const store = new SteppedStore();
            const { events, post, hook } = replica({ webhookStore: store, webhookRetryDelaysMs: [100], respond, onerror: vi.fn() });
            hook.strandAfter(1000);
            const onUnsubscribe = vi.fn();
            const handle = events.registerEvent('t', { payloadSchema: P, check: () => ({ events: [], cursor: 'c0' }), onUnsubscribe });
            // The create's write lands, and its answer waits for the test.
            const put = store.holdPut();
            const creating = client(events).subscribe({ name: 't' });
            await put.reached;
            put.write();
            await vi.advanceTimersByTimeAsync(2000);
            const [record] = await stored(store, 't');
            await handle.terminate(revoked(), { subscriptionId: record!.id });
            expect(await stored(store, 't')).toEqual([]);
            expect(onUnsubscribe).toHaveBeenCalledOnce();
            await post.until(2);

            // The termination's first POST was refused; the create resuming leaves its retry alone.
            put.answer();
            expect(errorOf(await creating)).toEqual(REVOKED);
            expect(onUnsubscribe).toHaveBeenCalledOnce();
            await vi.advanceTimersByTimeAsync(100);
            // The retry signs off the fake clock: wait for its POST (after the verification and the refused first).
            await post.until(3);
            expect(post.deliveries().map(request => bodyOf(request).type)).toEqual(['terminated', 'terminated']);
        });

        it("drops a create's replay when another replica ended its stored record before the termination parked on that create", async () => {
            const store = new SteppedStore();
            const a = replica({ webhookStore: store });
            const b = replica({ webhookStore: store });
            const handle = a.events.registerEvent('e', { emitOnly: true, payloadSchema: P });
            const other = b.events.registerEvent('e', { emitOnly: true, payloadSchema: P });
            const alice = client(a.events);
            const { cursor: start } = subscribed(await alice.subscribe());
            await handle.emit({ eventId: 'first', data: { n: 1 } });
            await a.events.settled();
            // A create that replays `first`: its write lands, and its answer waits for the test.
            const put = store.holdPut();
            const creating = alice.subscribe({ url: OTHER_HOOK, cursor: start });
            await put.reached;
            put.write();
            await settle();
            const id = idOf(['u1', OTHER_HOOK, 'e', {}]);
            await handle.terminate(revoked(), { subscriptionId: id });
            await other.terminate(revoked(), { subscriptionId: id });
            expect(await store.get(id)).toBeUndefined();
            await b.post.until(1);

            put.answer();
            expect(errorOf(await creating)).toEqual(REVOKED);
            await a.events.settled();
            // An attempt already being signed when the create forgot the id still reaches the sender, with its signal aborted.
            expect(a.post.deliveries().filter(request => request.url === OTHER_HOOK && !request.signal.aborted)).toEqual([]);
            expect(b.post.deliveries().map(request => [request.url, bodyOf(request).type])).toEqual([[OTHER_HOOK, 'terminated']]);
        });
    });
});

describe('test hook', () => {
    it('drops its webhook state on restart() and keeps the store', async () => {
        const onSubscribe = vi.fn();
        const store = new InMemoryWebhookSubscriptionStore();
        const { events, post, hook } = replica({ webhookStore: store, respond: echo(() => ({ status: 500, body: '' })) });
        const handle = events.registerEvent('e', { emitOnly: true, payloadSchema: P, onSubscribe });
        const { id } = subscribed(await client(events).subscribe());
        await handle.emit({ data: { n: 1 } });
        await post.until(2);
        await settle();
        expect(hook.state()).toMatchObject({ webhookSubscriptions: 1, webhookExpiryTimers: 1 });

        hook.restart();
        expect(hook.state()).toMatchObject({ webhookSubscriptions: 0, webhookExpiryTimers: 0 });
        await vi.advanceTimersByTimeAsync(600_000);
        expect(post.requests).toHaveLength(2);
        expect(await store.get(id)).toBeDefined();

        // The stored record survives, so the next subscribe refreshes it: no verification, no onSubscribe.
        subscribed(await client(events).subscribe());
        expect(onSubscribe).toHaveBeenCalledOnce();
        expect(post.requests).toHaveLength(2);
        expect(hook.state().webhookExpiryTimers).toBe(1);
    });

    it('admits a callback whose origin the test hook trusted', async () => {
        const { events, post, hook } = replica();
        events.registerEvent('e', { emitOnly: true, payloadSchema: P });
        const url = 'http://127.0.0.1:9000/hook';
        expect(errorOf(await client(events).subscribe({ url }))).toMatchObject({ code: -32_602 });
        hook.addTrustedOrigin('http://127.0.0.1:9000');
        subscribed(await client(events).subscribe({ url }));
        expect(post.requests.map(request => [request.url, request.trusted])).toEqual([[url, true]]);
    });
});
