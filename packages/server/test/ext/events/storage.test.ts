import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as z from 'zod/v4';

import type { EventOccurrence, EventsOptions } from '../../../src/ext/events/index';
import { EventsError, EventsExtension, InMemoryEventsStorage, InMemoryWebhookSubscriptionStore } from '../../../src/ext/events/index';
import * as shims from '../../../src/shimsNode';
import { errorOf, readFrames, resultOf, serve } from './harness';

const SECRET = `whsec_${btoa('a'.repeat(32))}`;
const payloadSchema = z.object({ to: z.string(), text: z.string() });
const range = (count: number) => Array.from({ length: count }, (_, index) => `e${index + 1}`);
const pause = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));
const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);

interface Post {
    url: string;
    headers: Readonly<Record<string, string>>;
    eventId?: string;
    type?: string;
    cursor?: string | null;
    status?: number;
}

// A host that starts a new instance for every call, so only the storage carries anything over.
class Host {
    storage = new InMemoryEventsStorage();
    posts: Post[] = [];
    rows: Array<{ eventId: string; data: z.infer<typeof payloadSchema> }> = [];
    challenges = 0;
    echo = true;
    answer: (post: Post) => number | Promise<number> = () => 200;
    onSubscribe = vi.fn();
    onUnsubscribe = vi.fn();
    onCheck = vi.fn();
    // What a later deploy changes in the type's definition.
    deployed: object = {};

    constructor(
        readonly kind: 'emitOnly' | 'check',
        readonly options: EventsOptions = {}
    ) {}

    instance() {
        const events = new EventsExtension({
            storage: this.storage,
            webhookTtlMs: 3_600_000,
            webhookRetryDelaysMs: [1000, 2000],
            getPrincipal: ctx => ctx.http?.authInfo?.clientId ?? null,
            onerror: () => {},
            webhookSender: async ({ url, headers, body }) => {
                const post = { url, headers, ...JSON.parse(body) };
                if (post.type === 'verification') {
                    this.challenges += 1;
                    return { status: 200, body: JSON.stringify(this.echo ? { challenge: post.challenge } : {}) };
                }
                this.posts.push(post);
                post.status = await this.answer(post);
                return { status: post.status, body: '' };
            },
            ...this.options
        });
        const base = { payloadSchema, onSubscribe: this.onSubscribe, onUnsubscribe: this.onUnsubscribe, ...this.deployed };
        if (this.kind === 'emitOnly') {
            const handle = events.registerEvent('mail', {
                ...base,
                emitOnly: true,
                match: (ctx, event) => event.data.to === ctx.principal
            });
            return { events, handle, emit: handle.emit };
        }
        const handle = events.registerEvent('mail', {
            ...base,
            check: async (ctx, _args, cursor) => {
                const override: object | undefined = await this.onCheck(ctx.principal, ctx.signal);
                const from = Number(cursor ?? this.rows.length);
                const to = Math.min(this.rows.length, from + ctx.maxEvents!);
                return {
                    events: this.rows.slice(from, to).filter(row => row.data.to === ctx.principal),
                    cursor: String(to),
                    hasMore: to < this.rows.length,
                    ...override
                };
            }
        });
        const emit = async (row: Host['rows'][number]) => {
            this.rows.push(row);
        };
        return { events, handle, emit };
    }

    rpc(method: string, params: object = {}, who = 'alice', signal?: AbortSignal) {
        const delivery = method === 'poll' ? {} : { delivery: { mode: 'webhook', url: `https://hooks.example/${who}`, secret: SECRET } };
        return serve(this.instance().events, { authInfo: { token: 't', clientId: who, scopes: [] } }).rpc(
            `events/${method}`,
            {
                name: 'mail',
                ...delivery,
                ...params
            },
            { signal }
        );
    }

    async subscribe(params?: object, who?: string) {
        return resultOf(await this.rpc('subscribe', params, who));
    }

    async poll(cursor: unknown, params?: object) {
        const { events, ...rest } = resultOf(await this.rpc('poll', { cursor, ...params }));
        return { ...rest, cursor: rest.cursor, ids: (events as EventOccurrence[]).map(event => event.eventId) };
    }

    async produce(ids: string[], text = '') {
        for (const eventId of ids) await this.instance().emit({ eventId, data: { to: 'alice', text } });
    }

    flush() {
        return this.instance().events.flush();
    }

    // Ten minutes of cron, two flushes at once.
    async drain() {
        for (let round = 0; round < 20; round++) {
            advance(30_000);
            await Promise.all([this.flush(), this.flush()]);
        }
    }

    get sent() {
        return this.posts.map(post => post.eventId ?? post.type).sort();
    }
}

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    // As on Cloudflare Workers, where no timer sends.
    vi.spyOn(shims, 'TIMERS_OUTLIVE_REQUESTS', 'get').mockReturnValue(false);
});
afterEach(() => void vi.useRealTimers().restoreAllMocks());

describe.each(['emitOnly', 'check'] as const)('storage, %s type', kind => {
    let host: Host;
    beforeEach(() => void (host = new Host(kind)));

    it('serves poll and webhook from one type on separate instances, to its recipient only', async () => {
        const { cursor } = await host.subscribe();
        await host.subscribe({}, 'bob');
        await host.produce(['e1']);
        await host.drain();
        const polled = await host.poll(cursor);
        expect(polled).toMatchObject({ ids: ['e1'], truncated: false });
        expect(host.posts).toMatchObject([{ url: 'https://hooks.example/alice', eventId: 'e1', cursor: polled.cursor }]);
    });

    it('sends each event once however flushes overlap', async () => {
        await host.subscribe();
        host.answer = () => pause(2).then(() => 200);
        const runs = [];
        for (const id of range(150)) {
            await host.produce([id]);
            runs.push(host.flush());
        }
        await Promise.all(runs);
        expect(host.sent).toEqual(range(150).sort());
    });

    it('replays several pages from the cursor of a new subscription, but not of a refresh', async () => {
        const { cursor } = await host.poll(null);
        await host.produce(range(230));
        for (let round = 0; round < 2; round++) {
            await host.subscribe({ cursor });
            await host.drain();
        }
        expect(host.sent).toEqual(range(230).sort());
    });

    it('flushes what another instance left unsent', async () => {
        await host.subscribe();
        await host.produce(['e1']);
        await host.flush();
        expect(host.sent).toEqual(['e1']);
    });

    it('holds the cursor, not later events, behind a failing one, then gives it up with a gap', async () => {
        const { cursor } = await host.subscribe();
        host.answer = post => (post.eventId === 'e1' ? 500 : 200);
        await host.produce(['e1', 'e2']);
        await host.flush();
        expect(host.posts.find(post => post.eventId === 'e2')).toMatchObject({ cursor });
        expect(await host.subscribe()).toMatchObject({ cursor });
        await host.drain();
        expect(host.sent).toEqual(['e1', 'e1', 'e1', 'e2', 'gap']);
        expect(new Set(host.posts.map(post => post.headers['webhook-id'])).size).toBe(3);
        expect(await host.subscribe()).toMatchObject({ cursor: (await host.poll(null)).cursor, truncated: false });
    });

    it('tells the next refresh, and its retry, of a gap the receiver never acknowledged', async () => {
        const { cursor } = await host.subscribe();
        host.answer = () => 503;
        await host.produce(['e1']);
        await host.drain();
        expect(await host.subscribe({ cursor })).toMatchObject({ truncated: true, deliveryStatus: { lastError: 'http_5xx' } });
        const retried = await host.subscribe({ cursor });
        expect(retried.truncated).toBe(true);
        expect(await host.subscribe({ cursor: retried.cursor })).toMatchObject({ truncated: false });
    });

    it.each([
        [410, ['e1']],
        [413, ['e1', 'gap']]
    ])('does not retry a %i', async (status, sent) => {
        await host.subscribe();
        host.answer = () => status;
        await host.produce(['e1']);
        await host.drain();
        expect(host.sent).toEqual(sent);
    });

    it('takes over the POST of a stalled instance under the same webhook-id, and ignores its late answer', async () => {
        await host.subscribe();
        let late!: (status: number) => void;
        host.answer = () => new Promise(resolve => (late = resolve));
        await host.produce(['e1']);
        const stalled = host.flush();
        await vi.waitFor(() => expect(host.sent).toEqual(['e1']));
        host.answer = () => 200;
        await host.drain();
        late(500);
        await stalled;
        await host.drain();
        expect(host.sent).toEqual(['e1', 'e1']);
        expect(host.posts[1]!.headers['webhook-id']).toBe(host.posts[0]!.headers['webhook-id']);
    });

    it('retries in the first flush after the wait, however many come before it', async () => {
        await host.subscribe();
        host.answer = () => 500;
        await host.produce(['e1']);
        for (let round = 0; round < 3; round++) await host.flush();
        expect(host.sent).toEqual(['e1']);
        advance(1000);
        await host.flush();
        expect(host.sent).toEqual(['e1', 'e1']);
    });

    it('keeps records under 1 MiB with large events, and reports one too large to send', async () => {
        await host.subscribe();
        const swap = vi.spyOn(host.storage, 'swap');
        await host.produce(range(9), 'x'.repeat(250_000));
        await host.produce(['huge'], 'x'.repeat(300_000));
        await host.flush();
        expect(host.sent).toEqual([...range(9), 'gap']);
        expect(Math.max(...swap.mock.calls.map(call => call[2]?.value.length ?? 0))).toBeLessThan(2 ** 20);
    });

    it('loses nothing and sends no unsafe cursor while storage calls fail before or after they apply', async () => {
        host = new Host(kind, { webhookRetryDelaysMs: Array.from({ length: 50 }, () => 1000) });
        await host.subscribe();
        let seed = 7;
        const chance = (odds: number) => (seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647 < odds;
        const swap = host.storage.swap.bind(host.storage);
        const flaky = vi.spyOn(host.storage, 'swap').mockImplementation(async (...args) => {
            if (chance(0.5)) await pause();
            if (chance(0.1)) throw new Error('down');
            const swapped = await swap(...args);
            if (chance(0.1)) throw new Error('answer lost');
            return swapped;
        });
        const acknowledged = new Set<string | undefined>();
        const skipped: string[] = [];
        host.answer = post => {
            if (chance(0.3)) return 500;
            acknowledged.add(post.eventId);
            skipped.push(...range(Number(post.cursor!.split('.').at(-1))).filter(id => !acknowledged.has(id)));
            return 200;
        };
        for (const id of range(60)) {
            await host.produce([id]);
            await Promise.allSettled([host.flush(), host.flush(), host.flush()]);
            advance(10_000);
        }
        flaky.mockRestore();
        await host.drain();
        expect(acknowledged).toEqual(new Set(range(60)));
        expect(skipped).toEqual([]);
    });

    it('delivers once on in-process timers, with two instances running', async () => {
        vi.useRealTimers().restoreAllMocks();
        host = new Host(kind, { checkIntervalMs: 5, webhookRetryDelaysMs: [10] });
        await host.subscribe();
        await host.subscribe();
        host.answer = () => (host.posts.length === 1 ? 500 : 200);
        await host.produce(['e1']);
        await vi.waitFor(() => expect(host.posts).toHaveLength(2));
        await pause(50);
        expect(host.posts.map(post => post.status)).toEqual([500, 200]);
        await host.rpc('unsubscribe');
    });
});

describe('storage', () => {
    let host: Host;
    beforeEach(() => void (host = new Host('emitOnly')));

    it('has delivered an emit, retries included, once settled() resolves', async () => {
        vi.useRealTimers();
        await host.subscribe();
        vi.restoreAllMocks();
        Object.assign(host.options, { webhookRetryDelaysMs: [20] });
        host.answer = () => (host.posts.length === 1 ? 500 : 200);
        const { events, emit } = host.instance();
        await emit({ eventId: 'e1', data: { to: 'alice', text: '' } });
        await events.settled();
        expect(host.posts.map(post => post.status)).toEqual([500, 200]);
    });

    it('stores an emit once when it is retried after the answer of the storage was lost', async () => {
        const { cursor } = await host.poll(null);
        const append = host.storage.append.bind(host.storage);
        vi.spyOn(host.storage, 'append').mockImplementationOnce((...args) => append(...args).then(() => Promise.reject(new Error('lost'))));
        await expect(host.produce(['e1'])).rejects.toThrow('Events storage failed');
        await host.produce(['e1']);
        expect(await host.poll(cursor)).toMatchObject({ ids: ['e1'] });
    });

    it('pages polls, and reports old, trimmed and wiped events as a gap', async () => {
        const { cursor } = await host.subscribe();
        await host.produce(['e1']);
        advance(5000);
        await host.produce(['e2']);
        expect(await host.poll(cursor, { maxEvents: 1 })).toMatchObject({ ids: ['e1'], hasMore: true, truncated: false });
        expect(await host.poll(cursor, { maxAgeMs: 1000 })).toMatchObject({ ids: ['e2'], truncated: true });
        const read = host.storage.read.bind(host.storage);
        host.storage.read = (log, after, limit) => read(log, Math.max(after, 1), limit);
        expect(await host.poll(cursor)).toMatchObject({ ids: ['e2'], truncated: true });
        await host.drain();
        expect(host.sent).toEqual(['e2', 'gap']);
        host.storage = new InMemoryEventsStorage();
        await host.produce(['e3']);
        expect(await host.poll(cursor)).toMatchObject({ ids: ['e3'], truncated: true });
    });

    it('creates once for concurrent subscribes, and delivers what onSubscribe emits', async () => {
        host.onSubscribe.mockImplementation(() => host.produce(['e1']));
        await Promise.all([host.subscribe(), host.subscribe()]);
        await host.drain();
        expect(host.onSubscribe).toHaveBeenCalledOnce();
        expect(host.sent).toEqual(['e1']);
    });

    it('reaches every subscription in one flush', async () => {
        for (const tag of range(40)) await host.subscribe({ arguments: { tag } });
        await host.produce(['e1']);
        await host.flush();
        expect(host.posts).toHaveLength(40);
    });

    it('verifies a URL once for concurrent subscriptions to it', async () => {
        await Promise.all(range(8).map(tag => host.subscribe({ arguments: { tag } })));
        expect(host.challenges).toBe(1);
    });

    it('limits failed verifications across instances, and delivers nothing to an unverified URL', async () => {
        host.echo = false;
        for (const path of range(6))
            errorOf(await host.rpc('subscribe', { delivery: { mode: 'webhook', url: `https://victim.example/${path}`, secret: SECRET } }));
        await host.produce(['e1']);
        await host.drain();
        expect(host.challenges).toBe(3);
        expect(host.sent).toEqual([]);
    });

    it('counts the quota across instances, and frees an expired place', async () => {
        host.options.maxSubscriptions = 4;
        await host.subscribe();
        expect(errorOf(await host.rpc('subscribe', { arguments: { n: 2 } })).data).toMatchObject({ limit: 'principalSubscriptions' });
        advance(3_600_000);
        await host.subscribe({ arguments: { n: 2 } });
        expect(host.onUnsubscribe).toHaveBeenCalledOnce();
    });

    it('signs with both secrets after a rotation', async () => {
        await host.subscribe();
        await host.subscribe({
            delivery: { mode: 'webhook', url: 'https://hooks.example/alice', secret: `whsec_${btoa('b'.repeat(32))}` }
        });
        await host.produce(['e1']);
        await host.drain();
        expect(host.posts[0]!.headers['webhook-signature']!.split(' ')).toHaveLength(2);
    });

    it('stays unsubscribed when a POST in flight fails afterwards', async () => {
        await host.subscribe();
        host.answer = () => host.rpc('unsubscribe').then(() => 500);
        await host.produce(['e1']);
        await host.drain();
        expect(host.sent).toEqual(['e1']);
        expect(await host.storage.keys('webhook/')).toEqual([]);
    });

    it('ends an expired subscription once', async () => {
        await host.subscribe();
        advance(3_600_000);
        await host.produce(['e1']);
        await Promise.all([host.flush(), host.flush()]);
        expect(host.sent).toEqual([]);
        expect(host.onUnsubscribe).toHaveBeenCalledOnce();
    });

    it('retries a terminated body from other instances', async () => {
        const { id } = await host.subscribe();
        await host.subscribe({}, 'bob');
        host.answer = () => (host.posts.length === 1 ? 500 : 200);
        await host.instance().handle.terminate(new EventsError('forbidden', 'revoked'), { subscriptionId: id as string });
        await host.produce(['e1']);
        await host.drain();
        expect(host.sent).toEqual(['terminated', 'terminated']);
        expect(host.onUnsubscribe).toHaveBeenCalledOnce();
        expect(await host.storage.keys('webhook/')).toHaveLength(1);
    });

    it('fails a subscribe that another instance terminates meanwhile', async () => {
        host.onSubscribe.mockImplementation(() => host.instance().handle.terminate(new EventsError('forbidden', 'revoked')));
        expect(errorOf(await host.rpc('subscribe')).message).toBe('revoked');
        expect(host.onUnsubscribe).toHaveBeenCalledOnce();
        expect(await host.storage.keys('webhook/')).toEqual([]);
    });

    it('runs onUnsubscribe for a removed type', async () => {
        await host.subscribe();
        host.instance().handle.remove();
        await vi.waitFor(() => expect(host.onUnsubscribe).toHaveBeenCalledOnce());
    });

    it('serves the others when a check fails, and ends a subscription whose check refuses it', async () => {
        host = new Host('check');
        for (const who of ['alice', 'bob', 'carol']) await host.subscribe({}, who);
        host.onCheck.mockImplementation(who => {
            if (who === 'bob') throw new Error('upstream down');
            if (who === 'carol') throw new EventsError('forbidden', 'revoked');
        });
        await host.produce(['e1']);
        await expect(host.flush()).rejects.toThrow('upstream down');
        expect(host.sent).toEqual(['e1', 'terminated']);
    });

    it('sends after a check that outlasts the run', async () => {
        host = new Host('check');
        await host.subscribe();
        host.onCheck.mockImplementation(() => void advance(16_000));
        await host.produce(['e1']);
        await host.flush();
        expect(host.sent).toEqual(['e1']);
    });

    it('keeps the checks of overlapping flushes linear', async () => {
        host = new Host('check');
        await host.subscribe();
        let cursor = 0;
        host.onCheck.mockImplementation(() => pause(1).then(() => ({ cursor: String(++cursor) })));
        await Promise.all(range(30).map(() => host.flush()));
        expect(cursor).toBeLessThanOrEqual(60);
    });

    it('gives up on hung checks, and serves the other subscriptions meanwhile', async () => {
        host = new Host('check');
        await host.subscribe();
        for (const n of range(40)) await host.subscribe({ arguments: { n } }, 'bob');
        const signals: AbortSignal[] = [];
        host.onCheck.mockImplementation((who, signal) => (who === 'bob' ? new Promise(() => signals.push(signal)) : undefined));
        await host.produce(['e1']);
        vi.useRealTimers().useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
        const flush = host.flush().catch(String);
        await vi.advanceTimersByTimeAsync(10_000);
        await vi.waitFor(() => expect(host.sent).toEqual(['e1']));
        await vi.advanceTimersByTimeAsync(60_000);
        expect(await flush).toContain('gave up on reading');
        expect(signals.filter(signal => signal.aborted)).toHaveLength(40);
    });

    it('sends later events while one POST is slow', async () => {
        await host.subscribe();
        let answer!: (status: number) => void;
        host.answer = post => (post.eventId === 'e1' ? new Promise(resolve => (answer = resolve)) : 200);
        await host.produce(range(30));
        const flush = host.flush();
        await vi.waitFor(() => expect(host.posts).toHaveLength(30), 8000);
        answer(200);
        await flush;
        await host.drain();
        expect(host.sent).toEqual(range(30).sort());
    }, 10_000);

    it('refuses webhooks for a check without cursors', async () => {
        host = new Host('check');
        host.onCheck.mockReturnValue({ cursor: null });
        expect(errorOf(await host.rpc('subscribe')).data).toEqual({ feature: 'deliveryMode', value: 'webhook' });
        expect(await host.storage.keys('webhook/')).toEqual([]);
    });

    it('lets check revoke a subscription whose outbox is full', async () => {
        host = new Host('check');
        await host.subscribe();
        host.answer = () => 500;
        await host.produce(range(100));
        await host.flush();
        host.posts = [];
        host.answer = () => 200;
        host.onCheck.mockRejectedValue(new EventsError('forbidden', 'revoked'));
        await host.drain();
        expect(host.sent).toEqual(['terminated']);
    });

    it('tells the retry of a subscribe of the same gap', async () => {
        for (let round = 0; round < 2; round++) expect(await host.subscribe({ cursor: 'stale' })).toMatchObject({ truncated: true });
    });

    it('skips to the maxAgeMs floor in one gap', async () => {
        const { cursor } = await host.poll(null);
        await host.produce(range(350));
        advance(60_000);
        await host.produce(['new']);
        expect(await host.poll(cursor, { maxAgeMs: 1000 })).toMatchObject({ ids: ['new'], truncated: true, hasMore: false });
    });

    it('keeps one principal from filling the quota with concurrent subscribes, and gives it its share', async () => {
        host = new Host('emitOnly', { maxSubscriptions: 8 });
        const keys = host.storage.keys.bind(host.storage);
        let open!: () => void;
        const gate = new Promise<void>(resolve => (open = resolve));
        let held = 0;
        // Every subscribe passes the first count, then waits in the second with its key reserved.
        const swap = vi.spyOn(host.storage, 'swap');
        host.storage.keys = async () => [];
        swap.mockImplementation(async (...args) => {
            const swapped = await InMemoryEventsStorage.prototype.swap.apply(host.storage, args);
            held += 1;
            await gate;
            return swapped;
        });
        const flood = Promise.all(range(10).map(n => host.rpc('subscribe', { arguments: { n } }, 'eve')));
        await vi.waitFor(() => expect(held).toBe(10));
        swap.mockRestore();
        host.storage.keys = keys;
        await host.subscribe();
        open();
        expect((await flood).filter(reply => 'result' in reply)).toHaveLength(2);
    });

    it.each(['unsubscribe', 'terminate'])('finishes onUnsubscribe after %s before the next onSubscribe', async how => {
        const calls: string[] = [];
        host.onSubscribe.mockImplementation(() => calls.push('start'));
        host.onUnsubscribe.mockImplementation(() => pause(200).then(() => calls.push('stop')));
        await host.subscribe();
        const ending = how === 'terminate' ? host.instance().handle.terminate(new EventsError('forbidden', 'revoked')) : host.rpc(how);
        await vi.waitFor(() => expect(host.onUnsubscribe).toHaveBeenCalled());
        await Promise.all([host.subscribe(), ending]);
        expect(calls).toEqual(['start', 'stop', 'start']);
    });

    it('leaves the signal of onSubscribe alone once the subscribe is answered', async () => {
        await host.subscribe();
        await pause(20);
        expect(host.onSubscribe.mock.calls[0]![0].signal.aborted).toBe(false);
    });

    it('delivers one eventId emitted for each of two recipients', async () => {
        for (const to of ['alice', 'bob']) {
            await host.subscribe({}, to);
            await host.instance().emit({ eventId: 'e1', data: { to, text: '' } });
        }
        await host.drain();
        expect(host.sent).toEqual(['e1', 'e1']);
    });

    it.each([
        [
            'transforms',
            z
                .string()
                .transform(text => text.toUpperCase())
                .pipe(z.string())
                .describe('new')
        ],
        [
            'throws',
            z
                .string()
                .refine(text => new URL(text))
                .describe('new')
        ]
    ])('replays events as emitted after a deploy whose payloadSchema %s', async (_what, text) => {
        const { cursor } = await host.poll(null);
        await host.produce(['e1'], 'hello');
        host.deployed = { payloadSchema: payloadSchema.extend({ text }) };
        expect(resultOf(await host.rpc('poll', { cursor }))).toMatchObject({ events: [{ data: { text: 'hello' } }], truncated: false });
    });

    it('bounds the slow checks a flush runs at once, and still reaches every subscription', async () => {
        host = new Host('check');
        await host.subscribe();
        for (const n of range(100)) await host.subscribe({ arguments: { n } }, 'bob');
        let hung = 0;
        host.onCheck.mockImplementation(who => (who === 'bob' ? new Promise(() => (hung += 1)) : undefined));
        await host.produce(['e1']);
        vi.useRealTimers().useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
        const flush = host.flush().catch(String);
        await vi.waitFor(() => expect(hung).toBeGreaterThan(0));
        await vi.advanceTimersByTimeAsync(30_000);
        await vi.waitFor(() => expect(hung).toBeGreaterThanOrEqual(64));
        expect(hung).toBe(64);
        await vi.waitFor(async () => {
            await vi.advanceTimersByTimeAsync(5000);
            expect(host.sent).toEqual(['e1']);
        }, 4000);
        await vi.advanceTimersByTimeAsync(180_000);
        await flush;
        expect(hung).toBe(100);
    });

    it('tells of a loss that follows the gap a subscribe answered with', async () => {
        for (const eventId of range(150)) await host.instance().emit({ eventId, data: { to: 'bob', text: '' } });
        await host.subscribe({ cursor: 'stale' });
        await host.produce(['lost', 'kept']);
        const read = host.storage.read.bind(host.storage);
        host.storage.read = (log, after, limit) => read(log, Math.max(after, 151), limit);
        await host.flush();
        expect(host.sent).toEqual(['gap', 'kept']);
    });

    it('sends the whole page of a slow check in one run', async () => {
        host = new Host('check');
        await host.subscribe();
        host.onCheck.mockImplementation(() => void advance(16_000));
        await host.produce(range(50));
        await host.flush();
        expect(host.posts).toHaveLength(50);
    });

    it.each(['subscribe', 'poll'])('gives a storage error to onerror, not to the client of %s', async method => {
        const onerror = vi.fn();
        const error = new Error('query failed with private parameters');
        host = new Host('emitOnly', { onerror });
        host.storage.swap = () => Promise.reject(error);
        expect(errorOf(await host.rpc(method))).toEqual({ code: -32_603, message: 'Events storage failed' });
        expect(onerror).toHaveBeenCalledWith(error);
    });

    it.each([
        ['turns webhooks off', { delivery: { webhook: false } }],
        ['refuses the stored arguments', { inputSchema: z.object({ room: z.string() }) }]
    ])('sends nothing new after a deploy that %s', async (_what, deployed) => {
        await host.subscribe();
        host.deployed = deployed;
        await host.produce(['e1']);
        await host.flush();
        expect(host.sent).toEqual([]);
    });

    it('says when the verification limit of a host frees up', async () => {
        for (const who of range(10)) await host.subscribe({}, who);
        advance(10_000);
        expect(errorOf(await host.rpc('subscribe')).data).toMatchObject({ retryAfterMs: 50_000 });
    });

    it('bounds the verification records, keeping the newest marks', async () => {
        await host.subscribe();
        await host.rpc('unsubscribe');
        const keys = await host.storage.keys('verification/');
        const value = JSON.stringify(range(1000).map(subject => [subject, Date.now() + 60_000]));
        for (const key of keys) await host.storage.swap(key, (await host.storage.get(key))!.version, { value, version: 'full' });
        await host.subscribe();
        await host.subscribe({ arguments: { n: 1 } });
        expect(host.challenges).toBe(2);
        for (const key of keys) expect(JSON.parse((await host.storage.get(key))!.value).length).toBeLessThanOrEqual(1000);
    });

    it('tells a push stream of each loss while it catches up', async () => {
        const { cursor } = await host.poll(null);
        await host.produce(range(250));
        // Retention drops the next entry before each page is read.
        const read = host.storage.read.bind(host.storage);
        host.storage.read = (log, after, limit) => read(log, after + 1, limit);
        const served = serve(host.instance().events, { authInfo: { token: 't', clientId: 'alice', scopes: [] } });
        const response = await served.post({ jsonrpc: '2.0', id: 1, method: 'events/stream', params: { name: 'mail', cursor } });
        let gaps = 0;
        for await (const frame of readFrames(response)) {
            const { params } = frame as { params?: { truncated?: boolean; eventId?: string } };
            if (params?.truncated) gaps += 1;
            if (params?.eventId === 'e250') break;
        }
        expect(gaps).toBe(3);
    });

    it.each([
        ['no second gap when it is unchanged', undefined, 0],
        ['a gap when it lost more meanwhile', 'e4', 1]
    ])('reads a truncated page too large to store again, with %s', async (_what, dropped, gaps) => {
        host = new Host('check');
        await host.produce(range(6), 'x'.repeat(200_000));
        host.onCheck.mockReturnValueOnce({ truncated: true });
        expect(await host.subscribe({ cursor: '0' })).toMatchObject({ truncated: true });
        host.onCheck.mockImplementation(() =>
            host.sent.includes('e6') ? undefined : { truncated: true, events: host.rows.filter(row => row.eventId !== dropped) }
        );
        await host.flush();
        expect(host.sent).toContain('e6');
        expect(host.sent.filter(sent => sent === 'gap')).toHaveLength(gaps);
    });

    it('undoes a subscribe cancelled during onSubscribe, so a retry starts it afresh', async () => {
        const controller = new AbortController();
        host.onSubscribe.mockImplementationOnce(async ({ signal }) => {
            controller.abort();
            await vi.waitFor(() => expect(signal.aborted).toBe(true));
        });
        await host.rpc('subscribe', {}, 'alice', controller.signal).catch(() => {});
        await host.subscribe();
        expect(host.onUnsubscribe).toHaveBeenCalledTimes(1);
        expect(host.onSubscribe.mock.calls.map(([ctx]) => ctx.signal.aborted)).toEqual([true, false]);
    });

    it('measures maxAgeMs from the request when the subscribe is slow', async () => {
        host = new Host('check');
        await host.produce(['e1']);
        Object.assign(host.rows[0]!, { timestamp: new Date(Date.now() - 5000).toISOString() });
        host.onSubscribe.mockImplementation(() => void advance(10_000));
        expect(await host.subscribe({ cursor: '0', maxAgeMs: 10_000 })).toMatchObject({ truncated: false });
        await host.flush();
        expect(host.sent).toEqual(['e1']);
    });

    it('refuses options that storage replaces or needs', async () => {
        const { storage } = host;
        expect(() => new EventsExtension({ storage, webhookStore: new InMemoryWebhookSubscriptionStore() })).toThrow(TypeError);
        expect(() => new EventsExtension({ storage }).registerEvent('x', { payloadSchema, emitOnly: true, replay: false })).toThrow(
            TypeError
        );
        await expect(new EventsExtension().flush()).rejects.toThrow(TypeError);
        await expect(new EventsExtension({ storage }).flush()).rejects.toThrow(TypeError);
    });
});

describe('flush() beside the timers of its process', () => {
    const row = { eventId: 'e1', data: { to: 'alice', text: '' } };
    let host: Host;
    // A process that starts after the one that served the subscribe has gone.
    const restart = async (kind: Host['kind']) => {
        host = new Host(kind, { checkIntervalMs: 20, webhookRetryDelaysMs: [20] });
        await host.subscribe();
        vi.useRealTimers().restoreAllMocks();
        return host.instance();
    };
    const statuses = () => host.posts.map(post => post.status);
    afterEach(() => host.rpc('unsubscribe'));

    it('does the work of the timer an emit set, once', async () => {
        const { events, emit } = await restart('emitOnly');
        const keys = vi.spyOn(host.storage, 'keys');
        await emit(row);
        await events.flush();
        expect(statuses()).toEqual([200]);
        await pause(50);
        expect(keys).toHaveBeenCalledOnce();
    });

    it.each(['emitOnly', 'check'] as const)('waits for a POST that the timer of a %s type began', async kind => {
        const { events, emit } = await restart(kind);
        await events.flush();
        let answer!: (status: number) => void;
        host.answer = () => new Promise(resolve => (answer = resolve));
        await emit(row);
        await vi.waitFor(() => expect(host.sent).toEqual(['e1']), 4000);
        setTimeout(() => answer(200), 100);
        await events.flush();
        expect(statuses()).toEqual([200]);
    });

    it.each(['keys', 'get'] as const)('tries again on a timer when storage.%s() fails', async method => {
        const { events, emit } = await restart('emitOnly');
        await emit(row);
        vi.spyOn(host.storage, method).mockRejectedValueOnce(new Error('down'));
        await expect(events.flush()).rejects.toThrow('Events storage failed');
        await vi.waitFor(() => expect(statuses()).toEqual([200]), 4000);
    });

    it('holds settled() until a running flush is done', async () => {
        const { events, emit } = await restart('emitOnly');
        host.answer = () => pause(50).then(() => 200);
        await emit(row);
        const flushing = events.flush();
        await events.settled();
        expect(statuses()).toEqual([200]);
        await flushing;
    });

    it('shares one later pass among the emits that arrive during a pass', async () => {
        const { events, emit } = await restart('emitOnly');
        const stored = await host.storage.keys('webhook/');
        let list!: (keys: string[]) => void;
        const keys = vi.spyOn(host.storage, 'keys').mockReturnValueOnce(new Promise(resolve => (list = resolve)));
        for (const eventId of range(5)) await emit({ ...row, eventId }).then(() => pause(5));
        list(stored);
        await events.settled();
        expect(keys).toHaveBeenCalledTimes(2);
        expect(host.sent).toEqual(range(5));
    });

    it.each(['keys', 'get'] as const)('keeps to two runs however many emits arrive while storage.%s() is slow', async method => {
        const { events, emit } = await restart('emitOnly');
        vi.useFakeTimers();
        let release!: () => void;
        const released = new Promise<void>(resolve => (release = resolve));
        const real = host.storage[method].bind(host.storage);
        const slow = vi.spyOn(host.storage, method).mockImplementation(key => released.then<unknown>(() => real(key)) as never);
        for (const eventId of range(8)) {
            await emit({ ...row, eventId });
            await vi.advanceTimersByTimeAsync(1500);
        }
        expect(slow).toHaveBeenCalledTimes(2);
        release();
        await vi.waitFor(() => expect([...host.sent].sort()).toEqual(range(8)), 4000);
        const settled = vi.fn();
        void events.settled().then(settled);
        await vi.waitFor(() => expect(settled).toHaveBeenCalled(), 4000);
    });

    it('starts the next pass while a POST of the last is unanswered', async () => {
        const { events, emit } = await restart('emitOnly');
        await host.subscribe({}, 'bob');
        let answer!: (status: number) => void;
        host.answer = post => (post.eventId === 'e1' ? new Promise(resolve => (answer = resolve)) : 200);
        await emit(row);
        await vi.waitFor(() => expect(host.sent).toEqual(['e1']), 4000);
        await emit({ eventId: 'e2', data: { to: 'bob', text: '' } });
        await vi.waitFor(() => expect(host.sent).toEqual(['e1', 'e2']), 1500);
        answer(200);
        await events.settled();
    });

    it('sends and retries only in flush() with autoFlush off', async () => {
        await restart('emitOnly');
        host.options.autoFlush = false;
        const { events, emit } = host.instance();
        host.answer = () => (host.posts.length === 1 ? 500 : 200);
        await emit(row);
        for (const before of [[], [500]]) {
            await pause(100);
            expect(statuses()).toEqual(before);
            await events.flush();
        }
        expect(statuses()).toEqual([500, 200]);
    });

    it('resumes checks and retries after one flush at startup', async () => {
        const { events, emit } = await restart('check');
        await events.flush();
        host.answer = () => (host.posts.length === 1 ? 500 : 200);
        await emit(row);
        await vi.waitFor(() => expect(statuses()).toEqual([500, 200]), 4000);
    });
});
