import type { EventOccurrence } from '@modelcontextprotocol/core/ext/events';
import { WebhookControlBodySchema } from '@modelcontextprotocol/core/ext/events';
import {
    EventsError,
    generateWebhookSecret,
    parseWebhookSecret,
    verifyWebhookSignature
} from '@modelcontextprotocol/core-internal/ext/events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
    WebhookSendOutcome,
    WebhookSendRequest,
    WebhookSubscriptionRecord,
    WebhookSubscriptionStore
} from '../../../src/ext/events/types';
import type { WebhookEngineOptions } from '../../../src/ext/events/webhookEngine';
import { WebhookEngine } from '../../../src/ext/events/webhookEngine';

const HOOK_URL = 'https://hooks.example.com/mcp';
const ID = 'sub_1';
const SECRET = generateWebhookSecret();
const MESSAGE_ID = /^msg_[\w-]+$/;
const DELAYS = [5000, 30_000, 120_000, 300_000];

type Respond = (request: WebhookSendRequest) => WebhookSendOutcome | Promise<WebhookSendOutcome>;

interface Sent extends WebhookSendRequest {
    readonly at: number;
}

class MapStore implements WebhookSubscriptionStore {
    readonly records = new Map<string, WebhookSubscriptionRecord>();
    get(id: string): Promise<WebhookSubscriptionRecord | undefined> {
        return Promise.resolve(this.records.get(id));
    }
    put(record: WebhookSubscriptionRecord): Promise<void> {
        this.records.set(record.id, record);
        return Promise.resolve();
    }
    delete(id: string): Promise<boolean> {
        return Promise.resolve(this.records.delete(id));
    }
    async *listByName(name: string): AsyncIterable<WebhookSubscriptionRecord> {
        for (const record of this.records.values()) if (record.name === name) yield record;
    }
}

const ok: Respond = () => ({ status: 200, body: '' });

// Answers a verification challenge by echoing it, and anything else with 200.
const echo: Respond = request => {
    const body = JSON.parse(request.body) as { type?: string; challenge?: string };
    return { status: 200, body: body.type === 'verification' ? JSON.stringify({ challenge: body.challenge }) : '' };
};

const engines: WebhookEngine[] = [];

function occurrence(eventId: string, data?: Record<string, unknown>): EventOccurrence {
    return { eventId, name: 'e', timestamp: '2026-11-18T00:00:00.000Z', data: data ?? { n: 1 } };
}

function recordFor(overrides: Partial<WebhookSubscriptionRecord> = {}): WebhookSubscriptionRecord {
    return {
        id: ID,
        principal: 'u',
        name: 'e',
        arguments: {},
        url: HOOK_URL,
        secret: SECRET,
        expiresAt: Date.now() + 3_600_000,
        createdAt: Date.now(),
        ...overrides
    };
}

// An engine over a store holding `recordFor()`, with a sender that records each request and answers with `respond`; `options` sets `watches`, `now`, `retryDelaysMs` and `retryQueue`.
function setup(
    respond: Respond = ok,
    trustedOrigins: Set<string> = new Set(),
    options: Pick<WebhookEngineOptions, 'watches' | 'now' | 'retryDelaysMs' | 'retryQueue'> = {}
) {
    const store = new MapStore();
    const record = recordFor();
    store.records.set(record.id, record);
    const requests: Sent[] = [];
    const waiters: Array<{ count: number; resolve(): void }> = [];
    const sender = vi.fn((request: WebhookSendRequest): Promise<WebhookSendOutcome> => {
        requests.push({ ...request, at: Date.now() });
        for (const waiter of waiters.filter(w => requests.length >= w.count)) waiter.resolve();
        return Promise.resolve(respond(request));
    });
    // Resolves once `count` requests were sent; signing runs off the fake clock, so tests wait for sends.
    const until = (count: number): Promise<void> =>
        new Promise(resolve => {
            if (requests.length >= count) resolve();
            else waiters.push({ count, resolve });
        });
    const onerror = vi.fn();
    const engine = new WebhookEngine({ sender, store, trustedOrigins, onerror, ...options });
    engines.push(engine);
    return { engine, store, record, sender, requests, until, onerror };
}

// Lets the engine act on answers already received, without moving the clock.
const settle = (): Promise<unknown> => vi.advanceTimersByTimeAsync(0);

// Drops every timer without firing it, as Cloudflare Workers do once the request that set them ends; vi.clearAllTimers() also sets the clock back to its start, so the time is kept.
function dropTimers(): void {
    const now = Date.now();
    vi.clearAllTimers();
    vi.setSystemTime(now);
}

function verifies(request: WebhookSendRequest, secret: string): Promise<boolean> {
    const headers = request.headers;
    return verifyWebhookSignature(
        [parseWebhookSecret(secret)!],
        headers['webhook-id']!,
        Number(headers['webhook-timestamp']),
        request.body,
        headers['webhook-signature']!
    );
}

function bodyOf(request: WebhookSendRequest): Record<string, unknown> {
    return JSON.parse(request.body) as Record<string, unknown>;
}

// A responder that holds each event POST until the test answers it, counting the POSTs in flight at most; `fail` answers a POST with 503 at once, and a control body gets 200 at once.
function held(fail: (request: WebhookSendRequest) => boolean = () => false) {
    const answers: Array<() => void> = [];
    let inFlight = 0;
    let most = 0;
    const respond: Respond = request => {
        if ('type' in bodyOf(request)) return { status: 200, body: '' };
        inFlight += 1;
        most = Math.max(most, inFlight);
        if (fail(request)) {
            inFlight -= 1;
            return { status: 503, body: '' };
        }
        return new Promise(resolve =>
            answers.push(() => {
                inFlight -= 1;
                resolve({ status: 200, body: '' });
            })
        );
    };
    return { respond, answers, most: () => most };
}

// The body cursor of each event POST by eventId; signing is asynchronous, so the sends need not come in delivery order.
function cursorsByEvent(requests: WebhookSendRequest[]): Record<string, unknown> {
    return Object.fromEntries(requests.map(request => [bodyOf(request).eventId, bodyOf(request).cursor]));
}

beforeEach(() => {
    vi.useFakeTimers();
});

afterEach(() => {
    for (const engine of engines.splice(0)) engine.clear();
    vi.useRealTimers();
});

describe('endpoint verification', () => {
    it('verifies with a signed challenge and caches per principal and url', async () => {
        const { engine, requests } = setup(echo);
        await engine.verify('u', HOOK_URL, SECRET, ID);
        expect(requests).toHaveLength(1);
        const [request] = requests;
        expect(bodyOf(request!)).toEqual({ type: 'verification', challenge: expect.stringMatching(/^[\w-]{43}$/) });
        expect(request!.headers).toMatchObject({
            'Content-Type': 'application/json',
            'webhook-id': expect.stringMatching(/^msg_verification_[\w-]+$/),
            'webhook-timestamp': String(Math.floor(Date.now() / 1000)),
            'X-MCP-Subscription-Id': ID
        });
        expect(await verifies(request!, SECRET)).toBe(true);

        await engine.verify('u', HOOK_URL, SECRET, 'sub_2');
        expect(requests).toHaveLength(1);
        await engine.verify('v', HOOK_URL, SECRET, 'sub_3');
        expect(requests).toHaveLength(2);
        expect(bodyOf(requests[1]!).challenge).not.toBe(bodyOf(request!).challenge);
    });

    const failures: Array<[WebhookSendOutcome, string]> = [
        [{ status: 200, body: '{"challenge":"wrong"}' }, 'challenge_failed'],
        [{ status: 200, body: 'not json' }, 'challenge_failed'],
        [{ status: 404, body: '' }, 'challenge_failed'],
        [{ error: 'connection_refused' }, 'connection_refused'],
        [{ error: 'timeout' }, 'timeout'],
        [{ error: 'tls_error' }, 'tls_error']
    ];
    it.each(failures)('fails verification with %o as %s, and answers it again without a POST for 60 s', async (outcome, reason) => {
        const { engine, requests } = setup(() => outcome);
        await expect(engine.verify('u', HOOK_URL, SECRET, ID)).rejects.toMatchObject({ code: -32_027, data: { reason } });
        await vi.advanceTimersByTimeAsync(59_999);
        await expect(engine.verify('u', HOOK_URL, SECRET, 'sub_2')).rejects.toMatchObject({ code: -32_027, data: { reason } });
        expect(requests).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1);
        await expect(engine.verify('u', HOOK_URL, SECRET, ID)).rejects.toBeInstanceOf(EventsError);
        expect(requests).toHaveLength(2);
    });

    it.each<[string, Respond, string, string, number]>([
        ['its sender rejects', () => Promise.reject(new Error('socket hang up')), SECRET, 'socket hang up', 1],
        ['signing it rejects', ok, 'whsec_not-a-secret', 'a webhook secret is not a Standard Webhooks secret', 0]
    ])(
        'fails a verification as connection_refused when %s: reported, remembered for 60 s, and counted at the host and for the principal',
        async (_label, respond, secret, message, sends) => {
            const { engine, requests, onerror } = setup(respond);
            const refused = { code: -32_027, data: { reason: 'connection_refused' } };
            await expect(engine.verify('u', HOOK_URL, secret, ID)).rejects.toMatchObject(refused);
            expect(onerror).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: expect.stringContaining(message) }));
            expect(engine.remembered).toMatchObject({ failed: 1, hostFailures: 1, principalFailures: 1 });
            await expect(engine.verify('u', HOOK_URL, secret, 'sub_2')).rejects.toMatchObject(refused);
            expect(requests).toHaveLength(sends);
        }
    );

    it('caches a failure per principal and url', async () => {
        const { engine, requests } = setup(request => (request.url === HOOK_URL ? { error: 'connection_refused' } : echo(request)));
        await expect(engine.verify('u', HOOK_URL, SECRET, ID)).rejects.toMatchObject({ data: { reason: 'connection_refused' } });
        await engine.verify('u', `${HOOK_URL}/other`, SECRET, 'sub_2');
        await expect(engine.verify('v', HOOK_URL, SECRET, 'sub_3')).rejects.toMatchObject({ data: { reason: 'connection_refused' } });
        expect(requests).toHaveLength(3);
    });

    it('still caches a success: later subscriptions of the pair send no POST and never reach the host limit', async () => {
        const { engine, requests } = setup(echo);
        await engine.verify('u', HOOK_URL, SECRET, ID);
        for (let n = 2; n <= 20; n++) await engine.verify('u', HOOK_URL, SECRET, `sub_${n}`);
        expect(requests).toHaveLength(1);
    });

    it('sends one verification POST to a host at a time: another pair waits its turn', async () => {
        const answers: Array<() => void> = [];
        const { engine, requests, until } = setup(
            request => new Promise(resolve => answers.push(() => resolve(echo(request) as WebhookSendOutcome)))
        );
        const first = engine.verify('u', HOOK_URL, SECRET, ID);
        await until(1);
        // The same pair waits for the handshake in flight; another pair to that host waits its turn; another host does not wait.
        const samePair = engine.verify('u', HOOK_URL, SECRET, 'sub_2');
        const otherPair = engine.verify('v', 'https://HOOKS.example.com/other', SECRET, 'sub_3');
        const otherHost = engine.verify('v', 'https://elsewhere.example.com/mcp', SECRET, 'sub_4');
        await until(2);
        await settle();
        expect(requests.map(request => request.url)).toEqual([HOOK_URL, 'https://elsewhere.example.com/mcp']);

        answers[0]!();
        await expect(Promise.all([first, samePair])).resolves.toEqual([undefined, undefined]);
        await until(3);
        expect(requests[2]!.url).toBe('https://HOOKS.example.com/other');
        answers[1]!();
        answers[2]!();
        await expect(Promise.all([otherPair, otherHost])).resolves.toEqual([undefined, undefined]);
        expect(requests).toHaveLength(3);
    });

    it('refuses a verification at once when 10 already wait for the host', async () => {
        const answers: Array<() => void> = [];
        const { engine, requests, until } = setup(
            request => new Promise(resolve => answers.push(() => resolve(echo(request) as WebhookSendOutcome)))
        );
        const outcome = (n: number) =>
            engine.verify(`u${n}`, HOOK_URL, SECRET, `sub_${n}`).then(
                () => 'verified',
                (error: unknown) => error
            );
        const waiting = [outcome(0)];
        await until(1);
        for (let n = 1; n <= 10; n++) waiting.push(outcome(n));
        await expect(engine.verify('u11', HOOK_URL, SECRET, 'sub_11')).rejects.toMatchObject({
            code: -32_025,
            data: { limit: 'verification', retryAfterMs: 5000 }
        });

        // They go one at a time; the window's limit refuses the 11th POST in 60 s when its turn comes.
        for (let n = 1; n <= 10; n++) {
            answers[n - 1]!();
            await until(Math.min(n + 1, 10));
            await settle();
        }
        answers[9]!();
        const outcomes = await Promise.all(waiting);
        expect(outcomes.slice(0, 10)).toEqual(Array.from({ length: 10 }, () => 'verified'));
        expect(outcomes[10]).toMatchObject({ code: -32_025, data: { limit: 'verification', retryAfterMs: 60_000 } });
        expect(requests).toHaveLength(10);
    });

    it('takes a queued verification whose subscribe is cancelled out of the queue at once, without a POST', async () => {
        const answers: Array<() => void> = [];
        const { engine, requests, until } = setup(
            request => new Promise(resolve => answers.push(() => resolve(echo(request) as WebhookSendOutcome)))
        );
        const first = engine.verify('u0', HOOK_URL, SECRET, 'sub_0');
        await until(1);
        const cancel = new AbortController();
        const cancelled = engine.verify('u1', HOOK_URL, SECRET, 'sub_1', cancel.signal).catch((error: unknown) => error);
        // Another subscribe of a pair keeps that pair's handshake queued when one of its callers is cancelled.
        const sharedCancel = new AbortController();
        const sharedLeaving = engine.verify('u2', HOOK_URL, SECRET, 'sub_2', sharedCancel.signal).catch((error: unknown) => error);
        const sharedStaying = engine.verify('u2', HOOK_URL, SECRET, 'sub_3');
        const reason = new Error('request cancelled');
        cancel.abort(reason);
        sharedCancel.abort(reason);
        expect(await cancelled).toBe(reason);
        expect(await sharedLeaving).toBe(reason);

        answers[0]!();
        await first;
        await until(2);
        expect(requests[1]!.headers['X-MCP-Subscription-Id']).toBe('sub_2');
        answers[1]!();
        await expect(sharedStaying).resolves.toBeUndefined();
        await settle();
        expect(requests).toHaveLength(2);
    });

    it('rejects the verifications waiting for a host on clear()', async () => {
        const { engine, until } = setup(() => new Promise<never>(() => {}));
        void engine.verify('u', HOOK_URL, SECRET, ID).catch(() => {});
        await until(1);
        const waiting = engine.verify('v', HOOK_URL, SECRET, 'sub_2');
        engine.clear();
        await expect(waiting).rejects.toMatchObject({ code: -32_025, data: { limit: 'verification' } });
    });

    it('sends at most 10 verification POSTs to a host per rolling 60 s', async () => {
        const { engine, requests } = setup(echo);
        for (let n = 1; n <= 10; n++) {
            await engine.verify(`u${n}`, HOOK_URL, SECRET, `sub_${n}`);
            await vi.advanceTimersByTimeAsync(1000);
        }
        await expect(engine.verify('u11', 'https://Hooks.Example.com/mcp', SECRET, 'sub_11')).rejects.toMatchObject({
            code: -32_025,
            data: { limit: 'verification', retryAfterMs: 50_000 }
        });
        await engine.verify('u11', 'https://elsewhere.example.com/mcp', SECRET, 'sub_12');
        expect(requests).toHaveLength(11);

        await vi.advanceTimersByTimeAsync(50_000);
        await engine.verify('u11', HOOK_URL, SECRET, 'sub_11');
        expect(requests).toHaveLength(12);
    });

    it("refuses a principal's fourth verification to a host after three failed there in 60 s, while another principal still verifies", async () => {
        const answers = new Map<string, () => void>();
        const { engine, requests, until } = setup(request => {
            const id = request.headers['X-MCP-Subscription-Id']!;
            if (id.startsWith('sub_u')) return { error: 'connection_refused' };
            if (id !== 'sub_v') return echo(request);
            return new Promise(resolve => answers.set(id, () => resolve(echo(request) as WebhookSendOutcome)));
        });
        for (let n = 1; n <= 3; n++) {
            await expect(engine.verify('u', `${HOOK_URL}/${n}`, SECRET, `sub_u${n}`)).rejects.toMatchObject({ code: -32_027 });
        }
        await vi.advanceTimersByTimeAsync(1000);
        const other = engine.verify('v', `${HOOK_URL}/v`, SECRET, 'sub_v');
        await until(4);
        // Refused at once, without waiting for the slot another principal's verification holds.
        const refused = { code: -32_025, data: { limit: 'verification', retryAfterMs: 59_000 } };
        await expect(engine.verify('u', 'https://HOOKS.example.com/4', SECRET, 'sub_u4')).rejects.toMatchObject(refused);
        answers.get('sub_v')!();
        await expect(other).resolves.toBeUndefined();
        await engine.verify('w', `${HOOK_URL}/w`, SECRET, 'sub_w');
        expect(requests).toHaveLength(5);

        // Once its first failure leaves the window, the principal verifies there again.
        await vi.advanceTimersByTimeAsync(59_000);
        await expect(engine.verify('u', `${HOOK_URL}/4`, SECRET, 'sub_u4')).rejects.toMatchObject({ code: -32_027 });
        expect(requests).toHaveLength(6);
    });

    it("refuses at its turn a principal's verification that waited while its third failure at the host came in", async () => {
        const answers: Array<() => void> = [];
        const { engine, requests, until } = setup(request =>
            request.headers['X-MCP-Subscription-Id']!.startsWith('sub_u')
                ? { error: 'timeout' }
                : new Promise(resolve => answers.push(() => resolve(echo(request) as WebhookSendOutcome)))
        );
        for (let n = 1; n <= 2; n++) {
            await expect(engine.verify('u', `${HOOK_URL}/${n}`, SECRET, `sub_u${n}`)).rejects.toMatchObject({ code: -32_027 });
        }
        const first = engine.verify('v', HOOK_URL, SECRET, 'sub_v');
        await until(3);
        const outcomes = [3, 4].map(n =>
            engine.verify('u', `${HOOK_URL}/${n}`, SECRET, `sub_u${n}`).then(
                () => 'verified',
                (error: { code?: unknown }) => error.code
            )
        );
        answers[0]!();
        await first;
        expect(await Promise.all(outcomes)).toEqual([-32_027, -32_025]);
        expect(requests.map(request => request.headers['X-MCP-Subscription-Id'])).toEqual(['sub_u1', 'sub_u2', 'sub_v', 'sub_u3']);
    });

    it("refuses a principal's fourth verification to a host while it holds three, sending or waiting, and another principal's still queues", async () => {
        const answers: Array<() => void> = [];
        const { engine, requests, until } = setup(
            request => new Promise(resolve => answers.push(() => resolve(echo(request) as WebhookSendOutcome)))
        );
        const mine = [1, 2, 3].map(n => engine.verify('u', `${HOOK_URL}/${n}`, SECRET, `sub_u${n}`));
        await until(1);
        // One sends and two wait: a fourth is refused at once.
        await expect(engine.verify('u', `${HOOK_URL}/4`, SECRET, 'sub_u4')).rejects.toMatchObject({
            code: -32_025,
            data: { limit: 'verification', retryAfterMs: 5000 }
        });
        const other = engine.verify('v', `${HOOK_URL}/v`, SECRET, 'sub_v');
        for (let n = 1; n <= 4; n++) {
            answers[n - 1]!();
            await until(Math.min(n + 1, 4));
            await settle();
        }
        await expect(Promise.all([...mine, other])).resolves.toHaveLength(4);
        expect(requests.map(request => request.headers['X-MCP-Subscription-Id'])).toEqual(['sub_u1', 'sub_u2', 'sub_u3', 'sub_v']);

        // Once those are done, the principal verifies there again.
        const again = engine.verify('u', `${HOOK_URL}/4`, SECRET, 'sub_u4');
        await until(5);
        answers[4]!();
        await expect(again).resolves.toBeUndefined();
    });

    it("refuses a principal's verification once 10 of its verifications failed in 60 s across the spellings of one destination, while another principal still verifies", async () => {
        const { engine, requests } = setup(request =>
            request.headers['X-MCP-Subscription-Id']!.startsWith('sub_u') ? { error: 'connection_refused' } : echo(request)
        );
        // Eleven hostnames for one destination: subdomains under a wildcard record, a trailing dot, an IPv4-mapped literal.
        const spellings = [
            ...Array.from({ length: 8 }, (_, n) => `https://a${n}.victim.example/hook`),
            'https://victim.example/hook',
            'https://victim.example./hook',
            'https://[::ffff:203.0.113.7]/hook'
        ];
        for (let n = 0; n < 10; n++) {
            await expect(engine.verify('u', spellings[n]!, SECRET, `sub_u${n}`)).rejects.toMatchObject({ code: -32_027 });
            await vi.advanceTimersByTimeAsync(1000);
        }
        const refused = { code: -32_025, data: { limit: 'verification', retryAfterMs: 50_000 } };
        await expect(engine.verify('u', spellings[10]!, SECRET, 'sub_u10')).rejects.toMatchObject(refused);
        expect(requests).toHaveLength(10);
        await engine.verify('v', spellings[10]!, SECRET, 'sub_v');
        expect(requests).toHaveLength(11);

        // Once its first failure leaves the window, the principal verifies again.
        await vi.advanceTimersByTimeAsync(50_000);
        await expect(engine.verify('u', spellings[10]!, SECRET, 'sub_u10')).rejects.toMatchObject({ code: -32_027 });
        expect(requests).toHaveLength(12);
    });

    it("refuses a principal's fourth verification at once while three of its verifications to other hosts are sent, and another principal's still goes", async () => {
        const answers: Array<() => void> = [];
        const { engine, requests, until } = setup(
            request => new Promise(resolve => answers.push(() => resolve(echo(request) as WebhookSendOutcome)))
        );
        const mine = [1, 2, 3].map(n => engine.verify('u', `https://h${n}.example.com/mcp`, SECRET, `sub_u${n}`));
        await until(3);
        await expect(engine.verify('u', 'https://h4.example.com/mcp', SECRET, 'sub_u4')).rejects.toMatchObject({
            code: -32_025,
            data: { limit: 'verification', retryAfterMs: 5000 }
        });
        const other = engine.verify('v', 'https://h4.example.com/mcp', SECRET, 'sub_v');
        await until(4);
        for (const answer of answers) answer();
        await expect(Promise.all([...mine, other])).resolves.toHaveLength(4);
        // The first three are signed concurrently, so they reach the sender in any order.
        const ids = requests.map(request => request.headers['X-MCP-Subscription-Id']);
        expect(ids.slice(0, 3).sort()).toEqual(['sub_u1', 'sub_u2', 'sub_u3']);
        expect(ids[3]).toBe('sub_v');

        // Once those are done, the principal verifies again, and holds no place after.
        const again = engine.verify('u', 'https://h4.example.com/mcp', SECRET, 'sub_u4');
        await until(5);
        answers[4]!();
        await expect(again).resolves.toBeUndefined();
        expect(engine.remembered.principalsHeld).toBe(0);
    });

    it('never refuses a principal whose verifications succeed, across any number of hosts', async () => {
        const { engine, requests } = setup(echo);
        for (let n = 1; n <= 20; n++) await engine.verify('u', `https://h${n}.example.com/mcp`, SECRET, `sub_${n}`);
        expect(requests).toHaveLength(20);
        expect(engine.remembered).toMatchObject({ principalsHeld: 0, principalFailures: 0 });
    });

    it('never refuses a principal whose verifications to a host succeed, short of the host total of 10 in 60 s', async () => {
        const { engine, requests } = setup(echo);
        for (let n = 1; n <= 10; n++) await engine.verify('u', `${HOOK_URL}/${n}`, SECRET, `sub_${n}`);
        expect(requests).toHaveLength(10);
        const full = { code: -32_025, data: { limit: 'verification', retryAfterMs: 60_000 } };
        await expect(engine.verify('u', `${HOOK_URL}/11`, SECRET, 'sub_11')).rejects.toMatchObject(full);
        await expect(engine.verify('v', `${HOOK_URL}/v`, SECRET, 'sub_v')).rejects.toMatchObject(full);
        expect(requests).toHaveLength(10);
    });

    it("drops the failed pairs, idle hosts and principals' failures at a host and anywhere that expired as it remembers the next one, well below the cap, and holds no count for a principal with none under way", async () => {
        const { engine } = setup(() => ({ error: 'timeout' }));
        const timeout = { data: { reason: 'timeout' } };
        await expect(engine.verify('u1', HOOK_URL, SECRET, 'sub_1')).rejects.toMatchObject(timeout);
        await expect(engine.verify('u2', 'https://b.example.com/mcp', SECRET, 'sub_2')).rejects.toMatchObject(timeout);
        expect(engine.remembered).toEqual({ failed: 2, hosts: 2, hostFailures: 2, principalsHeld: 0, principalFailures: 2 });
        // The first host is used again later, so it outlives the second.
        await vi.advanceTimersByTimeAsync(30_000);
        await expect(engine.verify('u3', HOOK_URL, SECRET, 'sub_3')).rejects.toMatchObject(timeout);
        expect(engine.remembered).toEqual({ failed: 3, hosts: 2, hostFailures: 3, principalsHeld: 0, principalFailures: 3 });

        await vi.advanceTimersByTimeAsync(30_000);
        await expect(engine.verify('u4', 'https://c.example.com/mcp', SECRET, 'sub_4')).rejects.toMatchObject(timeout);
        expect(engine.remembered).toEqual({ failed: 2, hosts: 2, hostFailures: 2, principalsHeld: 0, principalFailures: 2 });
    });

    it('releases a host slot held by a verification that never answers', async () => {
        let hang = true;
        const { engine, requests, until } = setup(request => (hang ? new Promise<never>(() => {}) : echo(request)));
        const first = engine.verify('u', HOOK_URL, SECRET, 'sub_1').catch((error: unknown) => error);
        await until(1);
        hang = false;
        const second = engine.verify('v', HOOK_URL, SECRET, 'sub_2');
        await settle();
        expect(requests).toHaveLength(1);

        // The request that sent it ended; past 60 s the next use fails it as a timeout and hands the host's slot on.
        await vi.advanceTimersByTimeAsync(61_000);
        expect(engine.busy).toBe(false);
        expect(await first).toMatchObject({ code: -32_027, data: { reason: 'timeout' } });
        expect(requests[0]!.signal.aborted).toBe(true);
        await second;
        expect(requests).toHaveLength(2);
        expect(engine.remembered).toMatchObject({ failed: 1, hostFailures: 1, principalsHeld: 0, principalFailures: 1 });
        await expect(engine.verify('u', HOOK_URL, SECRET, 'sub_3')).rejects.toMatchObject({ data: { reason: 'timeout' } });
        expect(requests).toHaveLength(2);
    });

    it('fails verification when a 404 echoes the challenge', async () => {
        const { engine } = setup(request => ({ status: 404, body: JSON.stringify({ challenge: bodyOf(request).challenge }) }));
        await expect(engine.verify('u', HOOK_URL, SECRET, ID)).rejects.toMatchObject({ data: { reason: 'challenge_failed' } });
    });

    it('verifies a trusted origin too, and reads the live trusted set', async () => {
        const trustedOrigins = new Set(['http://127.0.0.1:9000']);
        const { engine, record, requests, until } = setup(echo, trustedOrigins);
        await engine.verify('u', 'http://127.0.0.1:9000/hook', SECRET, ID);
        expect(requests).toHaveLength(1);
        expect(requests[0]!.trusted).toBe(true);

        engine.deliver(record, occurrence('evt_1'), 'p1', 'p0');
        await until(2);
        expect(requests[1]!.trusted).toBe(false);
        trustedOrigins.add('https://hooks.example.com');
        engine.deliver(record, occurrence('evt_2'), 'p2', 'p1');
        await until(3);
        expect(requests[2]!.trusted).toBe(true);
    });
});

describe('event delivery', () => {
    it('signs the raw body and keeps webhook-id across retries', async () => {
        let answer: WebhookSendOutcome = { status: 500, body: '' };
        const { engine, record, requests, until } = setup(() => answer);
        engine.track(ID, 'p0');
        engine.deliver(record, occurrence('evt_1'), 'p1', null);
        await until(1);
        await settle();
        answer = { status: 200, body: '' };
        await vi.advanceTimersByTimeAsync(5000);
        await until(2);

        const [first, second] = requests;
        expect(first!.headers['webhook-id']).toMatch(MESSAGE_ID);
        expect(second!.headers['webhook-id']).toBe(first!.headers['webhook-id']);
        expect(Number(second!.headers['webhook-timestamp']) - Number(first!.headers['webhook-timestamp'])).toBe(5);
        expect(second!.headers['webhook-signature']).not.toBe(first!.headers['webhook-signature']);
        for (const request of requests) {
            expect(request.headers).toMatchObject({ 'Content-Type': 'application/json', 'X-MCP-Subscription-Id': ID });
            expect(await verifies(request, SECRET)).toBe(true);
            // Nothing before it is unsettled, so it carries its own position.
            expect(bodyOf(request)).toEqual({ ...occurrence('evt_1'), cursor: 'p1' });
        }
    });

    it('gives each message its own webhook-id, never derived from eventId', async () => {
        const { engine, store, record, requests, until } = setup();
        const other = recordFor({ id: 'sub_2' });
        await store.put(other);
        engine.deliver(record, occurrence('evt_1'), 'p1', 'p0');
        engine.deliver(other, occurrence('evt_1'), 'p1', 'p0');
        await until(2);
        const ids = requests.map(request => request.headers['webhook-id']!);
        expect(new Set(ids).size).toBe(2);
        for (const id of ids) {
            expect(id).toMatch(MESSAGE_ID);
            expect(id).not.toContain('evt_1');
        }
    });

    it('retries on the documented schedule then abandons, reporting the event once', async () => {
        const { engine, record, requests, until, onerror } = setup(() => ({ status: 503, body: '' }));
        const start = Date.now();
        engine.track(ID, 'p0');
        engine.deliver(record, occurrence('evt_1'), 'p1', null);
        await until(1);
        for (const [index, delay] of DELAYS.entries()) {
            await settle();
            await vi.advanceTimersByTimeAsync(delay);
            await until(index + 2);
        }
        await settle();

        expect(requests.map(request => request.at - start)).toEqual([0, 5000, 35_000, 155_000, 455_000]);
        expect(new Set(requests.map(request => request.headers['webhook-id'])).size).toBe(1);
        expect(engine.watermark(ID)).toBe('p1');
        expect(engine.status(ID)).toMatchObject({ active: true, lastError: 'http_5xx' });
        expect(vi.getTimerCount()).toBe(0);
        await vi.advanceTimersByTimeAsync(3_600_000);
        expect(requests).toHaveLength(5);
        expect(onerror).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ message: `webhook subscription ${ID}: abandoned event evt_1 after 5 failed attempts` })
        );
    });

    it('reports the events abandoned within a minute of a report together, with how many and the latest', async () => {
        const { engine, record, requests, until, onerror } = setup(() => ({ status: 503, body: '' }));
        const reports = () => onerror.mock.calls.map(([error]) => (error as Error).message);
        engine.track(ID, 'p0');
        // Three events a second apart, so each attempt of evt_2 and evt_3 comes one and two seconds after evt_1's.
        for (let n = 1; n <= 3; n++) {
            if (n > 1) await vi.advanceTimersByTimeAsync(1000);
            engine.deliver(record, occurrence(`evt_${n}`), `p${n}`, null);
            await until(n);
            await settle();
        }
        let sent = 3;
        for (const delay of DELAYS) {
            await vi.advanceTimersByTimeAsync(delay - 2000);
            for (let n = 1; n <= 3; n++) {
                if (n > 1) await vi.advanceTimersByTimeAsync(1000);
                await until(++sent);
                await settle();
            }
        }
        expect(requests).toHaveLength(15);
        // evt_1 gave up at 455 s and is reported at once; evt_2 and evt_3, a second and two later, wait for the minute to pass.
        expect(reports()).toEqual([`webhook subscription ${ID}: abandoned event evt_1 after 5 failed attempts`]);
        await vi.advanceTimersByTimeAsync(57_999);
        expect(reports()).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(reports()).toEqual([
            `webhook subscription ${ID}: abandoned event evt_1 after 5 failed attempts`,
            `webhook subscription ${ID}: abandoned 2 more events since the last report, the latest evt_3`
        ]);
        expect(engine.watermark(ID)).toBe('p3');
        expect(vi.getTimerCount()).toBe(0);
    });

    it('drops the count of a forgotten subscription without reporting it', async () => {
        const { engine, record, until, onerror } = setup(() => ({ status: 503, body: '' }));
        engine.track(ID, 'p0');
        engine.deliver(record, occurrence('evt_1'), 'p1', null);
        engine.deliver(record, occurrence('evt_2'), 'p2', null);
        await until(2);
        for (const [index, delay] of DELAYS.entries()) {
            await settle();
            await vi.advanceTimersByTimeAsync(delay);
            await until(2 * (index + 2));
        }
        await settle();
        expect(onerror).toHaveBeenCalledOnce();
        engine.forget(ID);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(onerror).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('tells the subscriber of an abandoned event with one gap envelope at the watermark, after the next acknowledged delivery', async () => {
        let healthy = false;
        const { engine, record, requests, until } = setup(() => (healthy ? { status: 200, body: '' } : { status: 503, body: '' }));
        const gaps = () => requests.map(request => bodyOf(request)).filter(body => body.type === 'gap');
        engine.track(ID, 'p0');
        engine.deliver(record, occurrence('evt_1'), 'p1', null);
        await until(1);
        for (const [index, delay] of DELAYS.entries()) {
            await settle();
            await vi.advanceTimersByTimeAsync(delay);
            await until(index + 2);
        }
        await settle();
        expect(engine.watermark(ID)).toBe('p1');
        expect(gaps()).toEqual([]);

        healthy = true;
        engine.deliver(record, occurrence('evt_2'), 'p2', null);
        await until(7);
        await settle();
        expect(gaps()).toEqual([{ type: 'gap', cursor: 'p2' }]);
        expect(requests[6]!.headers['webhook-id']).toMatch(/^msg_gap_[\w-]+$/);
        engine.deliver(record, occurrence('evt_3'), 'p3', null);
        await until(8);
        await settle();
        expect(gaps()).toHaveLength(1);
    });

    it.each([
        ['a 413', 413, true],
        ['a 410', 410, false]
    ])('marks a gap for an event lost to %s answer, and for a body it does not send', async (_case, status, gap) => {
        const answers: WebhookSendOutcome[] = [{ status, body: '' }];
        const { engine, record, requests, until } = setup(() => answers.shift() ?? { status: 200, body: '' });
        const gaps = () => requests.map(request => bodyOf(request)).filter(body => body.type === 'gap');
        engine.track(ID, 'p0');
        engine.deliver(record, occurrence('evt_1'), 'p1', null);
        await until(1);
        await settle();
        engine.deliver(record, occurrence('evt_2'), 'p2', null);
        await until(gap ? 3 : 2);
        await settle();
        expect(gaps()).toEqual(gap ? [{ type: 'gap', cursor: 'p2' }] : []);

        engine.deliver(record, occurrence('evt_3', { blob: 'x'.repeat(262_144) }), 'p3', null);
        await settle();
        engine.deliver(record, occurrence('evt_4'), 'p4', null);
        await until(gap ? 5 : 4);
        await settle();
        expect(gaps().at(-1)).toEqual({ type: 'gap', cursor: 'p4' });
    });

    it('answers every refresh with the mark until one carries the watermark a truncated answer returned, and sends the envelope whatever refreshes answered; a type without replay gets neither', async () => {
        const answers: WebhookSendOutcome[] = [{ status: 413, body: '' }];
        const { engine, record, requests, until } = setup(() => answers.shift() ?? { status: 200, body: '' });
        const gaps = () => requests.map(request => bodyOf(request)).filter(body => body.type === 'gap');
        engine.track(ID, 'p0');
        engine.deliver(record, occurrence('evt_1'), 'p1', null);
        await until(1);
        await settle();
        // The answer carrying p1 was lost, so the same cursor comes again; then a refresh with p1 shows it arrived.
        expect(engine.answerGap(ID, 'p0')).toBe(true);
        expect(engine.answerGap(ID, 'p0')).toBe(true);
        expect(engine.answerGap(ID, 'p1')).toBe(false);
        engine.deliver(record, occurrence('evt_2'), 'p2', null);
        await until(2);
        await settle();
        expect(gaps()).toEqual([]);

        // A loss after a truncated answer is marked again: the watermark that answer returned no longer clears it.
        answers.push({ status: 413, body: '' });
        engine.deliver(record, occurrence('evt_3'), 'p3', null);
        await until(3);
        await settle();
        expect(engine.answerGap(ID, 'p2')).toBe(true);
        answers.push({ status: 413, body: '' });
        engine.deliver(record, occurrence('evt_4'), 'p4', null);
        await until(4);
        await settle();
        expect(engine.answerGap(ID, 'p3')).toBe(true);
        // The envelope goes after the next acknowledged delivery whatever refreshes answered, and its 2xx clears the mark.
        engine.deliver(record, occurrence('evt_5'), 'p5', null);
        await until(6);
        await settle();
        expect(gaps()).toEqual([{ type: 'gap', cursor: 'p5' }]);
        expect(engine.answerGap(ID, 'p3')).toBe(false);

        engine.track(ID, null);
        answers.push({ status: 413, body: '' });
        engine.deliver(record, occurrence('evt_6'), null, null);
        engine.deliver(record, occurrence('evt_7'), null, null);
        await until(8);
        await settle();
        expect(gaps()).toHaveLength(1);
        answers.push({ status: 413, body: '' });
        engine.deliver(record, occurrence('evt_8'), null, null);
        await until(9);
        await settle();
        expect(engine.answerGap(ID, null)).toBe(false);
    });

    it('keeps the mark when every POST of the gap envelope fails, and sends it again after the next acknowledged delivery', async () => {
        let gapAnswer: WebhookSendOutcome = { status: 503, body: '' };
        const answers: WebhookSendOutcome[] = [{ status: 413, body: '' }];
        const { engine, record, requests, until } = setup(request =>
            bodyOf(request).type === 'gap' ? gapAnswer : (answers.shift() ?? { status: 200, body: '' })
        );
        const gaps = () => requests.filter(request => bodyOf(request).type === 'gap');
        engine.track(ID, 'p0');
        engine.deliver(record, occurrence('evt_1'), 'p1', null);
        await until(1);
        await settle();
        engine.deliver(record, occurrence('evt_2'), 'p2', null);
        await until(3);
        for (const [index, delay] of DELAYS.entries()) {
            await settle();
            await vi.advanceTimersByTimeAsync(delay);
            await until(index + 4);
        }
        await settle();
        expect(gaps()).toHaveLength(5);
        expect(new Set(gaps().map(request => request.headers['webhook-id'])).size).toBe(1);

        gapAnswer = { status: 200, body: '' };
        engine.deliver(record, occurrence('evt_3'), 'p3', null);
        await until(9);
        await settle();
        expect(gaps().map(request => bodyOf(request))).toEqual([
            ...Array.from({ length: 5 }, () => ({ type: 'gap', cursor: 'p2' })),
            { type: 'gap', cursor: 'p3' }
        ]);
        // Acknowledged: no envelope after the next delivery, and a refresh answers truncated: false.
        engine.deliver(record, occurrence('evt_4'), 'p4', null);
        await until(10);
        await settle();
        expect(gaps()).toHaveLength(6);
        expect(engine.answerGap(ID, 'p0')).toBe(false);
    });

    it('keeps the mark for a lost answer to a refresh that already carried the watermark, and leaves it to the gap envelope', async () => {
        const { engine, record, requests, until } = setup();
        const gaps = () => requests.map(request => bodyOf(request)).filter(body => body.type === 'gap');
        engine.track(ID, 'p0');
        // Events lost before they reached the engine, while the subscriber's cursor is already at the watermark.
        engine.markGap(record, null);
        expect(engine.answerGap(ID, 'p0')).toBe(true);
        // That answer was lost: the retry carries the same cursor, which cannot show the answer arrived.
        expect(engine.answerGap(ID, 'p0')).toBe(true);
        engine.deliver(record, occurrence('evt_1'), 'p1', null);
        await until(2);
        await settle();
        expect(gaps()).toEqual([{ type: 'gap', cursor: 'p1' }]);
        expect(engine.answerGap(ID, 'p0')).toBe(false);
    });

    it('sends each attempt of a gap envelope at the watermark of that attempt', async () => {
        let gapAnswer: WebhookSendOutcome = { status: 503, body: '' };
        const answers: WebhookSendOutcome[] = [{ status: 413, body: '' }];
        const { engine, record, requests, until } = setup(request =>
            bodyOf(request).type === 'gap' ? gapAnswer : (answers.shift() ?? { status: 200, body: '' })
        );
        const gaps = () => requests.filter(request => bodyOf(request).type === 'gap');
        engine.track(ID, 'p0');
        engine.deliver(record, occurrence('evt_1'), 'p1', null);
        await until(1);
        await settle();
        engine.deliver(record, occurrence('evt_2'), 'p2', null);
        await until(3);
        await settle();
        // Acknowledged while the envelope waits for its retry: the retry must not take the subscriber's cursor back to p2.
        engine.deliver(record, occurrence('evt_3'), 'p3', null);
        await until(4);
        await settle();
        gapAnswer = { status: 200, body: '' };
        await vi.advanceTimersByTimeAsync(5000);
        await until(5);
        await settle();
        expect(gaps().map(request => bodyOf(request))).toEqual([
            { type: 'gap', cursor: 'p2' },
            { type: 'gap', cursor: 'p3' }
        ]);
        expect(new Set(gaps().map(request => request.headers['webhook-id'])).size).toBe(1);
        expect(engine.answerGap(ID, 'p0')).toBe(false);
        // A subscription this engine tracks no watermark for starts at the seed, and its acknowledged envelope clears the mark.
        engine.sendGap(recordFor({ id: 'sub_2' }), 'p9');
        await until(6);
        await settle();
        expect(bodyOf(requests.at(-1)!)).toEqual({ type: 'gap', cursor: 'p9' });
        expect(engine.answerGap('sub_2', 'p0')).toBe(false);
    });

    it('marks the loss sendGap() reports and sends its envelope at once: refreshes answer truncated until one is acknowledged, and a failed one goes again after the next acknowledged delivery', async () => {
        let healthy = false;
        const { engine, record, requests, until } = setup(() => (healthy ? { status: 200, body: '' } : { status: 503, body: '' }));
        const gaps = () => requests.map(request => bodyOf(request)).filter(body => body.type === 'gap');
        engine.track(ID, 'p0');
        engine.sendGap(record, 'p0');
        await until(1);
        for (const [index, delay] of DELAYS.entries()) {
            await settle();
            await vi.advanceTimersByTimeAsync(delay);
            await until(index + 2);
        }
        await settle();
        expect(gaps()).toEqual(Array.from({ length: 5 }, () => ({ type: 'gap', cursor: 'p0' })));
        expect(engine.answerGap(ID, 'p0')).toBe(true);

        healthy = true;
        engine.deliver(record, occurrence('evt_1'), 'p1', null);
        await until(7);
        await settle();
        expect(gaps().at(-1)).toEqual({ type: 'gap', cursor: 'p1' });
        expect(engine.answerGap(ID, 'p0')).toBe(false);
    });

    it('keeps a loss marked while the gap envelope is in flight, after a refresh with proof cleared the marks before it', async () => {
        let holdGap = true;
        let answerGap!: () => void;
        const answers: WebhookSendOutcome[] = [
            { status: 413, body: '' },
            { status: 200, body: '' },
            { status: 413, body: '' }
        ];
        const { engine, record, requests, until } = setup(request => {
            if (bodyOf(request).type !== 'gap') return answers.shift() ?? { status: 200, body: '' };
            if (!holdGap) return { status: 200, body: '' };
            holdGap = false;
            return new Promise(resolve => (answerGap = () => resolve({ status: 200, body: '' })));
        });
        const gaps = () => requests.map(request => bodyOf(request)).filter(body => body.type === 'gap');
        engine.track(ID, 'p0');
        engine.deliver(record, occurrence('evt_1'), 'p1', null);
        await until(1);
        await settle();
        // evt_2 is acknowledged, so the envelope for evt_1 goes out and waits for its answer.
        engine.deliver(record, occurrence('evt_2'), 'p2', null);
        await until(3);
        await settle();
        expect(gaps()).toEqual([{ type: 'gap', cursor: 'p2' }]);
        // A refresh with proof clears that mark meanwhile, and then evt_3 is lost too.
        expect(engine.answerGap(ID, 'p0')).toBe(true);
        expect(engine.answerGap(ID, 'p2')).toBe(false);
        engine.deliver(record, occurrence('evt_3'), 'p3', null);
        await until(4);
        await settle();
        // The envelope's acknowledgement covers only the marks made before its body was built.
        answerGap();
        await settle();
        expect(engine.answerGap(ID, 'p0')).toBe(true);
        engine.deliver(record, occurrence('evt_4'), 'p4', null);
        await until(6);
        await settle();
        expect(gaps()).toEqual([
            { type: 'gap', cursor: 'p2' },
            { type: 'gap', cursor: 'p4' }
        ]);
        expect(engine.answerGap(ID, 'p0')).toBe(false);
    });

    it('sends a gap envelope only once no event POST is in flight, at the position the last of them settled at', async () => {
        const hold = held();
        const { engine, record, requests, until } = setup(hold.respond);
        const gaps = () => requests.map(request => bodyOf(request)).filter(body => body.type === 'gap');
        engine.track(ID, 'p0');
        engine.markGap(record, null);
        engine.deliver(record, occurrence('evt_1'), 'p1', null);
        engine.deliver(record, occurrence('evt_2'), 'p2', null);
        await until(2);
        // One event is acknowledged, which calls for the envelope, while the other is still in flight.
        hold.answers[0]!();
        await settle();
        expect(gaps()).toEqual([]);
        hold.answers[1]!();
        await until(3);
        await settle();
        expect(gaps()).toEqual([{ type: 'gap', cursor: 'p2' }]);
        expect(engine.answerGap(ID, 'p0')).toBe(false);
    });

    it.each([410, 413])('treats %i as final for the message', async status => {
        const { engine, store, record, requests, until } = setup(() => ({ status, body: '' }));
        const put = vi.spyOn(store, 'put');
        const remove = vi.spyOn(store, 'delete');
        engine.track(ID, 'p0');
        engine.deliver(record, occurrence('evt_1'), 'p1', null);
        await until(1);
        await settle();

        expect(engine.watermark(ID)).toBe('p1');
        expect(engine.status(ID)).toEqual({ active: true, lastDeliveryAt: null, lastError: 'http_4xx' });
        expect(vi.getTimerCount()).toBe(0);
        await vi.advanceTimersByTimeAsync(600_000);
        expect(requests).toHaveLength(1);
        expect(store.records.get(ID)).toBe(record);
        expect(put).not.toHaveBeenCalled();
        expect(remove).not.toHaveBeenCalled();
    });

    it('records a hanging receiver as timeout and retries', async () => {
        // Like a sender whose request timer fires: no answer for 5 s, then `timeout`.
        let hang = true;
        const { engine, record, requests, until } = setup(() =>
            hang ? new Promise(resolve => setTimeout(() => resolve({ error: 'timeout' }), 5000)) : { status: 204, body: '' }
        );
        const start = Date.now();
        engine.deliver(record, occurrence('evt_1'), 'p1', 'p0');
        await until(1);
        await vi.advanceTimersByTimeAsync(5000);
        expect(engine.status(ID)).toEqual({
            active: true,
            lastDeliveryAt: null,
            lastError: 'timeout',
            failedSince: new Date(start + 5000).toISOString()
        });
        expect(engine.watermark(ID)).toBe('p0');

        hang = false;
        await vi.advanceTimersByTimeAsync(4999);
        expect(requests).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1);
        await until(2);
        await settle();
        expect(requests[1]!.at - start).toBe(10_000);
        expect(engine.status(ID)).toEqual({ active: true, lastDeliveryAt: new Date(start + 10_000).toISOString(), lastError: null });
        expect(engine.watermark(ID)).toBe('p1');
    });

    it('holds the watermark behind an unacknowledged event, and sends an event its own position once nothing before it is unsettled (SEP-3415)', async () => {
        let failFirst = true;
        const { engine, record, requests, until } = setup(request =>
            failFirst && bodyOf(request).eventId === 'evt_1' ? { status: 500, body: '' } : { status: 200, body: '' }
        );
        engine.track(ID, 'p0');
        engine.deliver(record, occurrence('evt_1'), 'p1', null);
        engine.deliver(record, occurrence('evt_2'), 'p2', null);
        engine.deliver(record, occurrence('evt_3'), 'p3', null);
        await until(3);
        await settle();
        expect(engine.watermark(ID)).toBe('p0');
        // The first carries its own position; the others, behind it while it is unsettled, the watermark.
        expect(cursorsByEvent(requests)).toEqual({ evt_1: 'p1', evt_2: 'p0', evt_3: 'p0' });

        failFirst = false;
        await vi.advanceTimersByTimeAsync(5000);
        await until(4);
        await settle();
        expect(engine.watermark(ID)).toBe('p3');

        expect(bodyOf(requests[3]!).cursor).toBe('p1');
        engine.deliver(record, occurrence('evt_4'), 'p4', null);
        await until(5);
        expect(bodyOf(requests[4]!).cursor).toBe('p4');
    });

    it('advance() moves an idle watermark at once, and one with a message pending once it settles, unless a later delivery came first', async () => {
        let answer: WebhookSendOutcome = { status: 500, body: '' };
        const { engine, record, requests, until } = setup(() => answer);
        engine.advance(ID, 'p9');
        expect(engine.watermark(ID)).toBeUndefined();
        engine.track(ID, 'p0');
        engine.advance(ID, 'p1');
        expect(engine.watermark(ID)).toBe('p1');

        engine.deliver(record, occurrence('evt_2'), 'p2', null);
        await until(1);
        await settle();
        engine.advance(ID, 'p5');
        expect(engine.watermark(ID)).toBe('p1');

        answer = { status: 200, body: '' };
        await vi.advanceTimersByTimeAsync(5000);
        await until(2);
        await settle();
        expect(bodyOf(requests[1]!).cursor).toBe('p2');
        expect(engine.watermark(ID)).toBe('p5');

        // A delivery after the advance supersedes it: the watermark goes to that event, not back to the advance.
        answer = { status: 500, body: '' };
        engine.deliver(record, occurrence('evt_6'), 'p6', null);
        await until(3);
        await settle();
        engine.advance(ID, 'p7');
        engine.deliver(record, occurrence('evt_8'), 'p8', null);
        answer = { status: 200, body: '' };
        await until(4);
        await vi.advanceTimersByTimeAsync(5000);
        await until(5);
        await settle();
        expect(engine.watermark(ID)).toBe('p8');
    });

    it('tracks an unknown subscription from the seed, so every POST carries a cursor (F3a)', async () => {
        const { engine, record, requests, until } = setup();
        expect(engine.watermark(ID)).toBeUndefined();
        expect(engine.status(ID)).toBeUndefined();
        engine.deliver(record, occurrence('evt_1'), 'p1', 'p0');
        engine.deliver(record, occurrence('evt_2'), 'p2', 'p1');
        await until(2);
        await settle();
        expect(cursorsByEvent(requests)).toEqual({ evt_1: 'p1', evt_2: 'p0' });
        expect(engine.watermark(ID)).toBe('p2');
        expect(engine.status(ID)).toEqual({ active: true, lastDeliveryAt: new Date().toISOString(), lastError: null });
    });

    it('sends cursor null for an event type without replay', async () => {
        const { engine, record, requests, until } = setup();
        engine.deliver(record, occurrence('evt_1'), null, null);
        await until(1);
        await settle();
        expect(bodyOf(requests[0]!)).toHaveProperty('cursor', null);
        expect(engine.watermark(ID)).toBeNull();
    });

    it('has at most 10 POSTs of a subscription in flight, retries included, and starts first attempts in position order', async () => {
        let fails = 1;
        const hold = held(request => bodyOf(request).eventId === 'evt_1' && fails-- > 0);
        const { engine, record, requests, until } = setup(hold.respond);
        engine.track(ID, 'p0');
        for (let n = 1; n <= 15; n++) engine.deliver(record, occurrence(`evt_${n}`), `p${n}`, null);
        // evt_1 fails at once and waits for its retry out of its slot, which evt_11 takes.
        await until(11);
        await settle();
        const eventIds = () => requests.map(request => bodyOf(request).eventId);
        expect(eventIds().sort()).toEqual(Array.from({ length: 11 }, (_, n) => `evt_${n + 1}`).sort());
        // The retry is due while ten POSTs are in flight: it waits its turn behind evt_12 … evt_15.
        await vi.advanceTimersByTimeAsync(5000);
        expect(requests).toHaveLength(11);
        for (let n = 0; n < 5; n++) {
            hold.answers[n]!();
            await until(12 + n);
        }
        await settle();
        expect(eventIds().slice(11)).toEqual(['evt_12', 'evt_13', 'evt_14', 'evt_15', 'evt_1']);
        expect(engine.watermark(ID)).toBe('p0');

        for (let n = 5; n < 15; n++) hold.answers[n]!();
        await settle();
        expect(hold.most()).toBe(10);
        expect(engine.watermark(ID)).toBe('p15');
    });

    it('holds at most 10 000 messages waiting for a slow receiver, abandoning the oldest and reporting them at most once a minute', async () => {
        const hold = held();
        const { engine, record, requests, until, onerror } = setup(hold.respond);
        const reports = () => onerror.mock.calls.map(([error]) => (error as Error).message);
        engine.track(ID, 'p0');
        // Ten in flight, 10 000 waiting, and five more: the five oldest waiting are abandoned, and the first is reported at once.
        for (let n = 1; n <= 10_015; n++) engine.deliver(record, occurrence(`evt_${n}`), `p${n}`, null);
        expect(reports()).toEqual([
            `webhook subscription ${ID}: abandoned event evt_11 past the 10000 messages it holds waiting, retrying or parked`
        ]);
        // A minute after that report the other four are reported together.
        await vi.advanceTimersByTimeAsync(59_999);
        expect(reports()).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(reports()[1]).toBe(`webhook subscription ${ID}: abandoned 4 more events since the last report, the latest evt_15`);
        // One more abandoned within a minute of that report waits for the next.
        engine.deliver(record, occurrence('evt_10016'), 'p10016', null);
        expect(reports()).toHaveLength(2);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(reports()).toEqual([
            `webhook subscription ${ID}: abandoned event evt_11 past the 10000 messages it holds waiting, retrying or parked`,
            `webhook subscription ${ID}: abandoned 4 more events since the last report, the latest evt_15`,
            `webhook subscription ${ID}: abandoned 1 more event since the last report, the latest evt_16`
        ]);

        await until(10);
        // The gap for the abandoned events waits until no event POST is in flight, which the backlog keeps from happening here.
        for (let n = 0; n < 10; n++) {
            hold.answers[n]!();
            await until(11 + n);
        }
        await settle();
        // The oldest message kept starts next, and the abandoned ones no longer hold the watermark back.
        const sent = requests.slice(10).map(request => bodyOf(request));
        expect(sent.filter(body => 'eventId' in body).map(body => body.eventId)).toEqual(
            Array.from({ length: 10 }, (_, n) => `evt_${17 + n}`)
        );
        expect(sent.filter(body => body.type === 'gap')).toHaveLength(0);
        expect(engine.watermark(ID)).toBe('p16');
        expect(hold.most()).toBe(10);
    }, 30_000);

    it('counts the messages waiting between retries towards the 10 000 it holds, for a receiver that fails under the suspension threshold', async () => {
        let events = 0;
        const waiters: Array<{ count: number; resolve(): void }> = [];
        const gaps: Array<Record<string, unknown>> = [];
        let gapped = (): void => {};
        // Every tenth event, `evt_ok` and every control body are acknowledged; the other events fail, 90 % of attempts, which suspends nothing.
        const { engine, record, onerror } = setup(request => {
            const body = bodyOf(request);
            if (body.type === 'gap') {
                gaps.push(body);
                gapped();
            }
            if ('type' in body) return { status: 200, body: '' };
            events += 1;
            for (const waiter of waiters.splice(0)) {
                if (events >= waiter.count) waiter.resolve();
                else waiters.push(waiter);
            }
            return /0$|ok$/.test(String(body.eventId)) ? { status: 200, body: '' } : { status: 503, body: '' };
        });
        const sent = (count: number): Promise<void> =>
            new Promise(resolve => (events >= count ? resolve() : waiters.push({ count, resolve })));
        const gapAt = (cursor: string): Promise<void> =>
            new Promise(resolve => {
                gapped = () => {
                    if (gaps.some(gap => gap.cursor === cursor)) resolve();
                };
                gapped();
            });
        engine.track(ID, 'p0');
        // Ten at a time, each failure waits 5 s for its retry, which the clock never reaches: 1 112 rounds leave 10 008.
        for (let round = 0; round < 1112; round++) {
            for (let n = 10 * round + 1; n <= 10 * round + 10; n++) engine.deliver(record, occurrence(`evt_${n}`), `p${n}`, null);
            await sent(10 * round + 10);
            await settle();
        }
        // One more acknowledged delivery sends the gap for the eight oldest, abandoned past the cap.
        engine.deliver(record, occurrence('evt_ok'), 'p11121', null);
        await sent(11_121);
        await settle();

        expect(onerror.mock.calls.map(([error]) => (error as Error).message)).toEqual([
            `webhook subscription ${ID}: abandoned event evt_1 past the 10000 messages it holds waiting, retrying or parked`
        ]);
        // 10 000 retry timers, and the report of the other seven.
        expect(vi.getTimerCount()).toBe(10_001);
        expect(engine.status(ID)).toMatchObject({ active: true });
        expect(engine.watermark(ID)).toBe('p8');
        // A gap envelope built before the last of them was abandoned tells of the others at an earlier watermark, and a later one of all eight.
        await gapAt('p8');
        expect(gaps.at(-1)).toEqual({ type: 'gap', cursor: 'p8' });
    }, 60_000);

    it('queues each delivery and returns without waiting for the receiver', async () => {
        const answers = new Map<string, (outcome: WebhookSendOutcome) => void>();
        const { engine, record, until } = setup(request => new Promise(resolve => answers.set(bodyOf(request).eventId as string, resolve)));
        expect(engine.deliver(record, occurrence('evt_1'), 'p1', 'p0')).toBeUndefined();
        expect(engine.deliver(record, occurrence('evt_2'), 'p2', 'p0')).toBeUndefined();
        await until(2);
        answers.get('evt_2')!({ status: 200, body: '' });
        await settle();
        expect(engine.watermark(ID)).toBe('p0');
        answers.get('evt_1')!({ status: 200, body: '' });
        await settle();
        expect(engine.watermark(ID)).toBe('p2');
    });

    it('dual-signs during the rotation grace window', async () => {
        const previous = generateWebhookSecret();
        const { engine, store, record, requests, until } = setup();
        const rotated = { ...record, previousSecret: { secret: previous, expiresAt: Date.now() + 300_000 } };
        await store.put(rotated);
        engine.deliver(rotated, occurrence('evt_1'), 'p1', 'p0');
        await until(1);
        const signatures = requests[0]!.headers['webhook-signature']!.split(' ');
        expect(signatures).toHaveLength(2);
        expect(signatures.every(signature => signature.startsWith('v1,'))).toBe(true);
        expect(await verifies(requests[0]!, SECRET)).toBe(true);
        expect(await verifies(requests[0]!, previous)).toBe(true);

        await vi.advanceTimersByTimeAsync(300_000);
        engine.deliver(rotated, occurrence('evt_2'), 'p2', 'p1');
        await until(2);
        expect(requests[1]!.headers['webhook-signature']!.split(' ')).toHaveLength(1);
        expect(await verifies(requests[1]!, SECRET)).toBe(true);
        expect(await verifies(requests[1]!, previous)).toBe(false);
    });

    it('signs each retry with the record as the store holds it then', async () => {
        let answer: WebhookSendOutcome = { status: 500, body: '' };
        const { engine, store, record, requests, until } = setup(() => answer);
        engine.deliver(record, occurrence('evt_1'), 'p1', 'p0');
        await until(1);
        await settle();
        const next = generateWebhookSecret();
        await store.put({ ...record, secret: next, previousSecret: { secret: SECRET, expiresAt: Date.now() + 300_000 } });
        answer = { status: 200, body: '' };
        await vi.advanceTimersByTimeAsync(5000);
        await until(2);
        expect(requests[1]!.headers['webhook-signature']!.split(' ')).toHaveLength(2);
        expect(await verifies(requests[1]!, next)).toBe(true);
    });

    it.each(['deleted', 'expired'])('stops retrying once the record is %s', async change => {
        const { engine, store, record, requests, until } = setup(() => ({ status: 500, body: '' }));
        engine.deliver(record, occurrence('evt_1'), 'p1', 'p0');
        await until(1);
        await settle();
        await (change === 'deleted' ? store.delete(ID) : store.put({ ...record, expiresAt: Date.now() + 4000 }));
        await vi.advanceTimersByTimeAsync(600_000);
        expect(requests).toHaveLength(1);
        expect(engine.watermark(ID)).toBeUndefined();
    });

    it('delivers by the record in the store, read once, when the copy handed to a delivery looks expired but a refresh extended it', async () => {
        const { engine, store, record, requests, until } = setup(ok, new Set(), { watches: () => true });
        const get = vi.spyOn(store, 'get');
        engine.track(ID, 'p0');
        // The copy a slow `check` run read before the refresh.
        engine.deliver({ ...record, expiresAt: Date.now() }, occurrence('evt_1'), 'p1', 'p0');
        await until(1);
        await settle();
        expect(get).toHaveBeenCalledOnce();
        expect(bodyOf(requests[0]!).eventId).toBe('evt_1');
        expect(engine.watermark(ID)).toBe('p1');
    });

    it.each(['gone', 'expired'])(
        'forgets the subscription without a POST when the copy handed to a delivery looks expired and the record in the store is %s',
        async change => {
            const { engine, store, record, requests } = setup(ok, new Set(), { watches: () => true });
            const get = vi.spyOn(store, 'get');
            const lapsed = { ...record, expiresAt: Date.now() };
            if (change === 'gone') store.records.delete(ID);
            else store.records.set(ID, lapsed);
            engine.track(ID, 'p0');
            engine.deliver(lapsed, occurrence('evt_1'), 'p1', 'p0');
            await settle();
            expect(get).toHaveBeenCalledOnce();
            expect(engine.size).toBe(0);
            expect(requests).toHaveLength(0);
        }
    );

    it('never sends a body over 256 KiB', async () => {
        const { engine, record, requests, until, onerror } = setup();
        const empty = JSON.stringify({ ...occurrence('evt_max', { blob: '' }), cursor: 'p0' });
        engine.deliver(record, occurrence('evt_max', { blob: 'x'.repeat(262_144 - empty.length) }), 'p1', 'p0');
        await until(1);
        expect(new TextEncoder().encode(requests[0]!.body).byteLength).toBe(262_144);

        // 131 072 two-byte characters: under the cap in UTF-16 code units, over it in UTF-8 bytes.
        engine.deliver(record, occurrence('evt_big', { blob: 'é'.repeat(131_072) }), 'p2', 'p1');
        await settle();
        expect(requests).toHaveLength(1);
        expect(onerror).toHaveBeenCalledTimes(1);
        expect(onerror.mock.calls[0]![0]).toBeInstanceOf(Error);
        expect((onerror.mock.calls[0]![0] as Error).message).toContain('262144');
        expect(engine.watermark(ID)).toBe('p2');
    });

    it('reports a sender that throws, counts it as a refused connection and retries the message', async () => {
        let fail = true;
        const { engine, record, until, onerror } = setup(() => {
            if (fail) throw new Error('sender broke');
            return { status: 200, body: '' };
        });
        engine.deliver(record, occurrence('evt_1'), 'p1', 'p0');
        await until(1);
        await settle();
        expect(onerror).toHaveBeenCalledWith(expect.objectContaining({ message: 'sender broke' }));
        expect(engine.status(ID)).toEqual({
            active: true,
            lastDeliveryAt: null,
            lastError: 'connection_refused',
            failedSince: expect.any(String)
        });
        fail = false;
        await vi.advanceTimersByTimeAsync(5000);
        await until(2);
        await settle();
        expect(engine.watermark(ID)).toBe('p1');
    });

    it('drops the fallback state of a subscription once the cap abandons the last redelivery waiting in process', async () => {
        const answers = held(request => bodyOf(request).eventId === 'evt_a');
        const { engine, record, until, onerror } = setup(answers.respond, new Set(), {
            retryDelaysMs: [100],
            retryQueue: () => Promise.reject(new Error('queue unavailable'))
        });
        // A POST without a position fails, and the queue refuses it, so it waits here.
        engine.deliver(record, occurrence('evt_a'), null, null);
        await until(1);
        await settle();
        expect(engine.fallbackSubscriptions).toBe(1);

        // 10 in flight and 10 000 waiting for a slot: one more than the cap with that redelivery.
        for (let n = 1; n <= 10_010; n++) engine.deliver(record, occurrence(`evt_${n}`), null, null);
        expect(onerror).toHaveBeenLastCalledWith(
            expect.objectContaining({ message: expect.stringMatching(/: abandoned event evt_a past the 10000 messages/) })
        );
        expect(engine.fallbackSubscriptions).toBe(0);
    });
});

describe('delivery status', () => {
    const categories: Array<[WebhookSendOutcome, string]> = [
        [{ error: 'connection_refused' }, 'connection_refused'],
        [{ error: 'tls_error' }, 'tls_error'],
        [{ status: 302, body: '' }, 'http_4xx'],
        [{ status: 404, body: 'not here' }, 'http_4xx'],
        [{ status: 500, body: 'oops' }, 'http_5xx']
    ];
    it.each(categories)('reports %o as lastError %s', async (outcome, category) => {
        const { engine, record, until } = setup(() => outcome);
        engine.deliver(record, occurrence('evt_1'), 'p1', 'p0');
        await until(1);
        await settle();
        expect(engine.status(ID)).toEqual({
            active: true,
            lastDeliveryAt: null,
            lastError: category,
            failedSince: new Date().toISOString()
        });
    });

    it('suspends a failing receiver on its first attempts, ten POSTs at a time, before any retry is due', async () => {
        const hold = held(() => true);
        const { engine, record, requests, until } = setup(hold.respond);
        const start = Date.now();
        engine.track(ID, 'p0');
        for (let n = 1; n <= 150; n++) engine.deliver(record, occurrence(`evt_${n}`), `p${n}`, null);
        await until(100);
        await settle();
        expect(engine.status(ID)).toMatchObject({ active: false });
        // Each a first attempt, at most nine of them past the 100th that suspended, with no clock time passed; the rest parked.
        await settle();
        expect(requests.length).toBeLessThanOrEqual(109);
        expect(new Set(requests.map(request => bodyOf(request).eventId)).size).toBe(requests.length);
        expect(Date.now()).toBe(start);
    });

    it('suspends when more than 95 % of at least 100 attempts in the last hour failed, and resume() retries what waited', async () => {
        let healthy = false;
        const { engine, record, requests, until } = setup(request =>
            healthy || Number((bodyOf(request).eventId as string).slice(4)) <= 5 ? { status: 200, body: '' } : { status: 503, body: '' }
        );
        engine.track(ID, 'p0');
        for (let n = 1; n <= 100; n++) engine.deliver(record, occurrence(`evt_${n}`), `p${n}`, null);
        await until(100);
        await settle();
        // 95 of 100 attempts failed: not more than 95 %.
        expect(engine.status(ID)).toMatchObject({ active: true });

        const failedAt = Date.now();
        engine.deliver(record, occurrence('evt_101'), 'p101', null);
        await until(101);
        await settle();
        expect(engine.status(ID)).toEqual({
            active: false,
            lastDeliveryAt: new Date(failedAt).toISOString(),
            lastError: 'http_5xx',
            failedSince: new Date(failedAt).toISOString()
        });

        engine.deliver(record, occurrence('evt_102'), 'p102', null);
        await vi.advanceTimersByTimeAsync(600_000);
        expect(requests).toHaveLength(101);
        expect(engine.watermark(ID)).toBe('p5');

        healthy = true;
        engine.resume(ID);
        await until(101 + 97);
        await settle();
        expect(engine.status(ID)).toEqual({ active: true, lastDeliveryAt: new Date().toISOString(), lastError: null });
        expect(engine.watermark(ID)).toBe('p102');
    });

    it('counts only the attempts of the last 60 minutes', async () => {
        let failing = true;
        const { engine, store, until } = setup(() => (failing ? { status: 503, body: '' } : { status: 200, body: '' }));
        const record = recordFor({ expiresAt: Date.now() + 86_400_000 });
        await store.put(record);
        engine.track(ID, 'p0');
        for (let n = 1; n <= 99; n++) engine.deliver(record, occurrence(`evt_${n}`), `p${n}`, null);
        await until(99);
        await settle();
        failing = false;
        await vi.advanceTimersByTimeAsync(5000);
        await until(198);
        await settle();
        expect(engine.watermark(ID)).toBe('p99');

        // Counted with the hour before, these would be 199 failures in 298 attempts; alone they are 100 in 100.
        await vi.advanceTimersByTimeAsync(3_600_000);
        failing = true;
        for (let n = 100; n <= 199; n++) engine.deliver(record, occurrence(`evt_${n}`), `p${n}`, null);
        await until(298);
        await settle();
        expect(engine.status(ID)).toMatchObject({ active: false });
    });

    it('counts the window per minute, so a subscription holds at most 60 counts however many attempts it makes', async () => {
        const { engine, store, until } = setup();
        const record = recordFor({ expiresAt: Date.now() + 86_400_000 });
        await store.put(record);
        engine.track(ID, 'p0');
        // A thousand attempts in one minute take one count.
        let sent = 0;
        const attempt = async (count: number) => {
            for (let n = 0; n < count; n++) {
                sent += 1;
                engine.deliver(record, occurrence(`evt_${sent}`), `p${sent}`, null);
            }
            await until(sent);
            await settle();
        };
        await attempt(1000);
        expect(engine.windowMinutes).toBe(1);

        // Ten attempts a minute for three hours: the counts of the minutes that left the window are dropped.
        for (let minute = 1; minute <= 180; minute++) {
            await vi.advanceTimersByTimeAsync(60_000);
            await attempt(10);
            expect(engine.windowMinutes).toBe(Math.min(minute + 1, 60));
        }
        expect(engine.status(ID)).toMatchObject({ active: true });
    }, 30_000);

    it('holds at most 10 000 messages while suspended, abandoning the oldest and reporting it', async () => {
        let healthy = false;
        const { engine, record, requests, until, onerror } = setup(() => (healthy ? { status: 200, body: '' } : { status: 503, body: '' }));
        engine.track(ID, 'p0');
        // 20 events, five failed attempts each: the 100th attempt suspends delivery as the last retries give up.
        for (let n = 1; n <= 20; n++) engine.deliver(record, occurrence(`evt_${n}`), `p${n}`, null);
        await until(20);
        for (const [index, delay] of DELAYS.entries()) {
            await settle();
            await vi.advanceTimersByTimeAsync(delay);
            await until(20 * (index + 2));
        }
        await settle();
        expect(engine.status(ID)).toMatchObject({ active: false });
        expect(engine.watermark(ID)).toBe('p20');

        for (let n = 21; n <= 10_021; n++) engine.deliver(record, occurrence(`evt_${n}`), `p${n}`, null);
        expect(engine.watermark(ID)).toBe('p21');
        expect(requests).toHaveLength(100);
        // The first of the 20 abandoned after five attempts was reported at once; the rest, and evt_21 past the cap, wait for the minute.
        const reports = () => onerror.mock.calls.map(([error]) => (error as Error).message);
        expect(reports()).toEqual([
            expect.stringMatching(new RegExp(`^webhook subscription ${ID}: abandoned event evt_\\d+ after 5 failed attempts$`))
        ]);

        healthy = true;
        engine.resume(ID);
        // And one gap envelope after the first acknowledged delivery.
        await until(100 + 10_000 + 1);
        await settle();
        expect(requests).toHaveLength(100 + 10_000 + 1);
        expect(requests.filter(request => bodyOf(request).type === 'gap')).toHaveLength(1);
        expect(requests.some(request => bodyOf(request).eventId === 'evt_21')).toBe(false);
        expect(engine.watermark(ID)).toBe('p10021');
        await vi.advanceTimersByTimeAsync(60_000);
        expect(reports()[1]).toBe(`webhook subscription ${ID}: abandoned 20 more events since the last report, the latest evt_21`);
    }, 30_000);

    it.each(['a due retry', 'a new delivery'])('releases a suspended subscription whose record expired, on %s', async path => {
        const { engine, store, record, requests, until } = setup(() => ({ status: 503, body: '' }));
        engine.track(ID, 'p0');
        for (let n = 1; n <= 100; n++) engine.deliver(record, occurrence(`evt_${n}`), `p${n}`, null);
        await until(100);
        await settle();
        expect(engine.status(ID)).toMatchObject({ active: false });

        const expired = { ...record, expiresAt: Date.now() + 1000 };
        await store.put(expired);
        if (path === 'a due retry') await vi.advanceTimersByTimeAsync(5000);
        else {
            await vi.advanceTimersByTimeAsync(1000);
            engine.deliver(expired, occurrence('evt_101'), 'p101', null);
        }
        await settle();
        expect(engine.size).toBe(0);
        expect(engine.watermark(ID)).toBeUndefined();
        expect(vi.getTimerCount()).toBe(0);
        expect(requests).toHaveLength(100);
    });

    it('resumes many parked messages at most 10 in flight, in position order', async () => {
        let healthy = false;
        const hold = held(() => !healthy);
        const { engine, record, requests, until } = setup(hold.respond);
        engine.track(ID, 'p0');
        for (let n = 1; n <= 100; n++) engine.deliver(record, occurrence(`evt_${n}`), `p${n}`, null);
        await until(100);
        await settle();
        expect(engine.status(ID)).toMatchObject({ active: false });
        for (let n = 101; n <= 130; n++) engine.deliver(record, occurrence(`evt_${n}`), `p${n}`, null);
        await settle();
        expect(requests).toHaveLength(100);

        healthy = true;
        engine.resume(ID);
        await until(110);
        await settle();
        expect(requests).toHaveLength(110);
        // Each answer frees a slot for the next message waiting.
        for (let n = 0; n < 30; n++) {
            hold.answers[n]!();
            await until(Math.min(111 + n, 130));
        }
        await settle();
        const resumed = requests.slice(100).map(request => bodyOf(request).eventId);
        expect(resumed.slice(0, 10).sort()).toEqual(Array.from({ length: 10 }, (_, n) => `evt_${101 + n}`).sort());
        expect(resumed.slice(10)).toEqual(Array.from({ length: 20 }, (_, n) => `evt_${111 + n}`));
        expect(hold.most()).toBe(10);
    });

    it('resume() does nothing for an active or unknown subscription', async () => {
        const { engine, record, requests, until } = setup();
        engine.resume(ID);
        expect(engine.status(ID)).toBeUndefined();
        engine.deliver(record, occurrence('evt_1'), 'p1', 'p0');
        await until(1);
        await settle();
        engine.resume(ID);
        await settle();
        expect(requests).toHaveLength(1);
        expect(engine.status(ID)).toMatchObject({ active: true });
    });
});

describe('control bodies', () => {
    it('sends gap and terminated control bodies', async () => {
        const { engine, record, requests } = setup(() => ({ status: 202, body: '' }));
        expect(await engine.sendControl(record, { type: 'gap', cursor: 'p9' })).toEqual({ status: 202, body: '' });
        expect(await engine.sendControl(record, { type: 'terminated', error: { code: -32_024, message: 'Forbidden' } })).toEqual({
            status: 202,
            body: ''
        });

        expect(requests.map(request => request.headers['webhook-id'])).toEqual([
            expect.stringMatching(/^msg_gap_[\w-]+$/),
            expect.stringMatching(/^msg_terminated_[\w-]+$/)
        ]);
        expect(bodyOf(requests[0]!)).toEqual({ type: 'gap', cursor: 'p9' });
        for (const request of requests) {
            expect(WebhookControlBodySchema.safeParse(bodyOf(request)).success).toBe(true);
            expect(request.headers).toMatchObject({ 'Content-Type': 'application/json', 'X-MCP-Subscription-Id': ID });
            expect(await verifies(request, SECRET)).toBe(true);
        }
    });

    it('retries a control body under one webhook-id, with a fresh timestamp and signature', async () => {
        let answer: WebhookSendOutcome = { status: 503, body: '' };
        const { engine, record, requests, until } = setup(() => answer);
        const outcome = engine.sendControl(record, { type: 'terminated', error: { code: -32_024, message: 'Forbidden' } });
        await until(1);
        await settle();
        answer = { status: 200, body: '' };
        await vi.advanceTimersByTimeAsync(5000);
        await until(2);
        expect(await outcome).toEqual({ status: 200, body: '' });

        const [first, second] = requests;
        expect(second!.headers['webhook-id']).toBe(first!.headers['webhook-id']);
        expect(Number(second!.headers['webhook-timestamp']) - Number(first!.headers['webhook-timestamp'])).toBe(5);
        expect(second!.headers['webhook-signature']).not.toBe(first!.headers['webhook-signature']);
        for (const request of requests) expect(await verifies(request, SECRET)).toBe(true);
    });

    it('resolves with the last answer once the retries run out', async () => {
        const { engine, record, requests, until } = setup(() => ({ error: 'connection_refused' }));
        const outcome = engine.sendControl(record, { type: 'gap', cursor: null });
        await until(1);
        for (const [index, delay] of DELAYS.entries()) {
            await settle();
            await vi.advanceTimersByTimeAsync(delay);
            await until(index + 2);
        }
        expect(await outcome).toEqual({ error: 'connection_refused' });
        expect(new Set(requests.map(request => request.headers['webhook-id'])).size).toBe(1);
        expect(vi.getTimerCount()).toBe(0);
    });

    it.each([410, 413])('treats %i as final for a control body', async status => {
        const { engine, record, requests } = setup(() => ({ status, body: '' }));
        expect(await engine.sendControl(record, { type: 'gap', cursor: 'p9' })).toEqual({ status, body: '' });
        expect(vi.getTimerCount()).toBe(0);
        await vi.advanceTimersByTimeAsync(600_000);
        expect(requests).toHaveLength(1);
    });

    it('never moves the watermark or the delivery status', async () => {
        const answers: Array<(outcome: WebhookSendOutcome) => void> = [];
        const { engine, record, until } = setup(request =>
            'type' in bodyOf(request) ? { status: 200, body: '' } : new Promise(resolve => answers.push(resolve))
        );
        await engine.sendControl(recordFor({ id: 'sub_2' }), { type: 'gap', cursor: 'p9' });
        expect(engine.size).toBe(0);

        engine.track(ID, 'p0');
        engine.deliver(record, occurrence('evt_1'), 'p1', null);
        await until(2);
        expect(await engine.sendControl(record, { type: 'gap', cursor: 'p9' })).toEqual({ status: 200, body: '' });
        expect(engine.watermark(ID)).toBe('p0');
        expect(engine.status(ID)).toEqual({ active: true, lastDeliveryAt: null, lastError: null });
        answers[0]!({ status: 200, body: '' });
        await settle();
        expect(engine.watermark(ID)).toBe('p1');
    });

    it.each(['forget', 'clear'])('stops retrying a control body on %s()', async stop => {
        const { engine, record, requests, until } = setup(() => ({ status: 503, body: '' }));
        const outcome = engine.sendControl(record, { type: 'gap', cursor: 'p9' });
        await until(1);
        await settle();
        if (stop === 'forget') engine.forget(ID);
        else engine.clear();
        expect(await outcome).toEqual({ status: 503, body: '' });
        expect(requests[0]!.signal.aborted).toBe(true);
        await vi.advanceTimersByTimeAsync(600_000);
        expect(requests).toHaveLength(1);
    });

    it('recovers a control body whose answer never comes, and one whose retry timer never fired', async () => {
        let respond: Respond = () => new Promise<never>(() => {});
        const { engine, record, requests, until } = setup(request => respond(request));
        const outcome = engine.sendControl(record, { type: 'gap', cursor: 'p9' });
        await until(1);
        // The request that sent it ended: the runtime dropped the POST and the request's timers.
        dropTimers();
        await vi.advanceTimersByTimeAsync(61_000);
        respond = () => ({ status: 503, body: '' });
        expect(engine.busy).toBe(true);
        expect(requests[0]!.signal.aborted).toBe(true);
        await vi.advanceTimersByTimeAsync(5000);
        await until(2);
        await settle();

        // The 503's retry timer is dropped too; the next use comes 2 s after it was due.
        dropTimers();
        await vi.advanceTimersByTimeAsync(32_000);
        respond = () => ({ status: 200, body: '' });
        expect(engine.busy).toBe(true);
        await until(3);
        expect(await outcome).toEqual({ status: 200, body: '' });
        expect(new Set(requests.map(request => request.headers['webhook-id'])).size).toBe(1);
        expect(engine.busy).toBe(false);
    });

    it('never sends a control body over 256 KiB', async () => {
        const { engine, record, sender, onerror } = setup();
        const error = { code: -32_024, message: 'Forbidden', data: { blob: 'x'.repeat(262_144) } };
        expect(await engine.sendControl(record, { type: 'terminated', error })).toBeUndefined();
        expect(sender).not.toHaveBeenCalled();
        expect((onerror.mock.calls[0]![0] as Error).message).toContain('262144');
    });
});

describe('forget and clear', () => {
    it('forget() stops the retries, and the last subscription of a url ends its verification', async () => {
        const { engine, record, requests, until } = setup(request =>
            bodyOf(request).type === 'verification' ? echo(request) : { status: 500, body: '' }
        );
        await engine.verify('u', HOOK_URL, SECRET, ID);
        await engine.verify('u', HOOK_URL, SECRET, 'sub_2');
        engine.deliver(record, occurrence('evt_1'), 'p1', 'p0');
        await until(2);
        await settle();

        engine.forget(ID);
        expect(engine.watermark(ID)).toBeUndefined();
        expect(engine.status(ID)).toBeUndefined();
        await vi.advanceTimersByTimeAsync(600_000);
        expect(requests).toHaveLength(2);
        await engine.verify('u', HOOK_URL, SECRET, 'sub_3');
        expect(requests).toHaveLength(2);

        engine.forget('sub_2');
        engine.forget('sub_3');
        await engine.verify('u', HOOK_URL, SECRET, ID);
        expect(requests).toHaveLength(3);
    });

    it('clear() drops every watermark, status, pending retry and verification, and aborts sends in flight', async () => {
        const answers: Array<(outcome: WebhookSendOutcome) => void> = [];
        const { engine, record, requests, until } = setup(request =>
            bodyOf(request).type === 'verification' ? echo(request) : new Promise(resolve => answers.push(resolve))
        );
        await engine.verify('u', HOOK_URL, SECRET, ID);
        engine.deliver(record, occurrence('evt_1'), 'p1', 'p0');
        await until(2);
        expect(requests[1]!.signal.aborted).toBe(false);

        engine.clear();
        expect(requests[1]!.signal.aborted).toBe(true);
        expect(engine.watermark(ID)).toBeUndefined();
        expect(engine.status(ID)).toBeUndefined();
        expect(engine.size).toBe(0);
        answers[0]!({ status: 500, body: '' });
        await vi.advanceTimersByTimeAsync(600_000);
        expect(requests).toHaveLength(2);
        expect(engine.status(ID)).toBeUndefined();

        await engine.verify('u', HOOK_URL, SECRET, ID);
        expect(requests).toHaveLength(3);
    });

    it('clear() forgets failed verifications and the host limits', async () => {
        let refuse = true;
        const { engine, requests } = setup(request => (refuse ? { error: 'timeout' } : echo(request)));
        await expect(engine.verify('u1', HOOK_URL, SECRET, 'sub_1')).rejects.toMatchObject({ data: { reason: 'timeout' } });
        for (let n = 2; n <= 10; n++)
            await expect(engine.verify(`u${n}`, HOOK_URL, SECRET, `sub_${n}`)).rejects.toBeInstanceOf(EventsError);
        await expect(engine.verify('u11', HOOK_URL, SECRET, 'sub_11')).rejects.toMatchObject({ code: -32_025 });
        await expect(engine.verify('u1', HOOK_URL, SECRET, 'sub_1')).rejects.toMatchObject({ code: -32_027 });
        expect(requests).toHaveLength(10);

        engine.clear();
        refuse = false;
        await engine.verify('u1', HOOK_URL, SECRET, 'sub_1');
        await engine.verify('u11', HOOK_URL, SECRET, 'sub_11');
        expect(requests).toHaveLength(12);
    });

    it('reads the record of an unwatched subscription again at its expiry, drops its state once it is gone, and clears that timer on every drop', async () => {
        const { engine, store, record, until } = setup();
        engine.deliver(record, occurrence('evt_1'), 'p1', 'p0');
        await until(1);
        await settle();
        expect(vi.getTimerCount()).toBe(1);

        await store.put({ ...record, expiresAt: record.expiresAt + 3_600_000 });
        await vi.advanceTimersByTimeAsync(3_600_000);
        expect(engine.size).toBe(1);
        expect(vi.getTimerCount()).toBe(1);
        store.records.delete(ID);
        await vi.advanceTimersByTimeAsync(3_600_000);
        expect(engine.size).toBe(0);
        expect(vi.getTimerCount()).toBe(0);

        for (const drop of ['forget', 'clear'] as const) {
            engine.deliver(recordFor(), occurrence('evt_2'), 'p2', 'p1');
            await settle();
            expect(vi.getTimerCount()).toBe(1);
            if (drop === 'forget') engine.forget(ID);
            else engine.clear();
            expect(vi.getTimerCount()).toBe(0);
        }
    });

    it('takes its start time at first use when the clock reads 0 where it is built or cleared, so a record created before that use begins with a gap mark', async () => {
        // Deployed Cloudflare Workers return 0 from Date.now() at module scope, where the engine is built.
        let zero = true;
        const { engine, store, record, requests, until } = setup(ok, new Set(), { now: () => (zero ? 0 : Date.now()) });
        zero = false;
        await vi.advanceTimersByTimeAsync(1000);
        engine.deliver(record, occurrence('evt_1'), 'p1', 'p0');
        await until(2);
        await settle();

        // A record created after the first use starts without one.
        await vi.advanceTimersByTimeAsync(1000);
        const later = recordFor({ id: 'sub_2' });
        await store.put(later);
        engine.deliver(later, occurrence('evt_2'), 'p1', 'p0');
        await until(3);
        await settle();

        // clear() starts the engine again, as a restart would; a reading of 0 there waits for the next use too.
        zero = true;
        engine.clear();
        zero = false;
        await vi.advanceTimersByTimeAsync(1000);
        engine.deliver(later, occurrence('evt_3'), 'p2', 'p1');
        await until(5);
        await settle();
        const sent = requests.map(request => [request.headers['X-MCP-Subscription-Id'], bodyOf(request).eventId ?? bodyOf(request).type]);
        expect(sent).toEqual([
            [ID, 'evt_1'],
            [ID, 'gap'],
            ['sub_2', 'evt_2'],
            ['sub_2', 'evt_3'],
            ['sub_2', 'gap']
        ]);
    });

    it('marks no gap as it begins durable deliveries to a record created before it started, whose upstream keeps the events', async () => {
        let zero = true;
        const { engine, record, requests, until } = setup(ok, new Set(), { now: () => (zero ? 0 : Date.now()) });
        zero = false;
        await vi.advanceTimersByTimeAsync(1000);
        engine.deliver(record, occurrence('evt_1'), 'p1', 'p0', true);
        await until(1);
        await settle();
        await vi.advanceTimersByTimeAsync(1000);
        expect(requests.map(request => bodyOf(request).eventId ?? bodyOf(request).type)).toEqual(['evt_1']);
        expect(engine.restartTold(ID)).toBe(false);
        expect(engine.answerGap(ID, 'p0')).toBe(false);
    });

    it('takes a non-zero clock reading at construction as its start time, so a record created after it but before the first use starts without a gap mark', async () => {
        const { engine, store, requests, until } = setup();
        await vi.advanceTimersByTimeAsync(1000);
        const later = recordFor({ id: 'sub_2' });
        await store.put(later);
        await vi.advanceTimersByTimeAsync(1000);
        engine.deliver(later, occurrence('evt_1'), 'p1', 'p0');
        await until(1);
        await settle();
        // A gap envelope would go out after the first acknowledgement, ahead of the next event.
        engine.deliver(later, occurrence('evt_2'), 'p2', 'p1');
        await until(2);
        await settle();
        expect(requests.map(request => bodyOf(request).eventId ?? bodyOf(request).type)).toEqual(['evt_1', 'evt_2']);
    });

    it('track() starts the watermark again for a subscription it already tracks', async () => {
        const { engine, record, until } = setup();
        engine.deliver(record, occurrence('evt_1'), 'p1', 'p0');
        await until(1);
        await settle();
        expect(engine.watermark(ID)).toBe('p1');
        engine.track(ID, 'c7');
        expect(engine.watermark(ID)).toBe('c7');
        expect(engine.size).toBe(1);
    });

    it('whenIdle() calls back at once with nothing pending, once every pending message settles, and on a drop', async () => {
        const { respond, answers } = held();
        const { engine, record, until } = setup(respond);
        const calls: string[] = [];
        engine.whenIdle(ID, () => calls.push('untracked'));
        engine.deliver(record, occurrence('evt_1'), 'p1', 'p0');
        engine.deliver(record, occurrence('evt_2'), 'p2', 'p0');
        engine.whenIdle(ID, () => calls.push('drained'));
        await until(2);
        answers.shift()!();
        await settle();
        expect(calls).toEqual(['untracked']);
        answers.shift()!();
        await settle();
        expect(calls).toEqual(['untracked', 'drained']);

        engine.deliver(record, occurrence('evt_3'), 'p3', 'p2');
        engine.whenIdle(ID, () => calls.push('dropped'));
        engine.forget(ID);
        await settle();
        expect(calls).toEqual(['untracked', 'drained', 'dropped']);
    });
});
