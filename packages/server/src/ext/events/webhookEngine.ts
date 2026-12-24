import type { DeliveryErrorCategory, DeliveryStatus, EventOccurrence, WebhookControlBody } from '@modelcontextprotocol/core/ext/events';
import { WEBHOOK_SUBSCRIPTION_ID_HEADER } from '@modelcontextprotocol/core/ext/events';
import {
    EventsError,
    generateWebhookId,
    parseWebhookSecret,
    signWebhook,
    timingSafeEqualString
} from '@modelcontextprotocol/core-internal/ext/events';

import type { WebhookRedelivery, WebhookSender, WebhookSendOutcome, WebhookSubscriptionRecord, WebhookSubscriptionStore } from './types';

// The default waits between the five attempts of one message or control body; after the last it is given up.
export const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [5000, 30_000, 120_000, 300_000];
// Non-2xx answers that end a message without a retry.
const FINAL_STATUSES: ReadonlySet<number> = new Set([410, 413]);
export const MAX_BODY_BYTES = 262_144;
// The most messages of one subscription waiting for a slot, between retries (redeliveries waiting in this process included) or parked, together: as many as the emit buffer holds by default.
export const MAX_HELD_MESSAGES = 10_000;
// The reason an event abandoned past MAX_HELD_MESSAGES is reported with.
const PAST_THE_CAP = `past the ${MAX_HELD_MESSAGES} messages it holds waiting, retrying or parked`;
// The most event POSTs of one subscription in flight at once.
export const MAX_IN_FLIGHT_PER_SUBSCRIPTION = 10;
// Abandoned events are reported at once, then counted and reported together at most this often per subscription.
const ABANDON_REPORT_INTERVAL_MS = 60_000;
// Delivery is suspended once more than 95 % of at least 100 attempts in the last 60 minutes failed, counted per minute.
const SUSPENSION_WINDOW_MINUTES = 60;
const MINUTE_MS = 60_000;
const SUSPENSION_MIN_ATTEMPTS = 100;
const SUSPENSION_FAILURE_PERCENT = 95;
// A failed verification of a (principal, url) is answered again for this long without a POST.
const FAILED_VERIFICATION_MS = 60_000;
// Verification POSTs to one destination host: one at a time, and at most 10 in any 60 s; at most 10 more wait their turn. One principal gets no more there once 3 of its verifications to the host failed in the window, until it moves.
export const VERIFICATIONS_PER_WINDOW = 10;
export const PRINCIPAL_FAILURES_PER_WINDOW = 3;
// Across every host, as many hostnames reach one destination: one principal holds at most 3 verifications at once, sending or waiting, and gets no more once 10 of its verifications failed in the window.
const PRINCIPAL_VERIFICATIONS_AT_ONCE = 3;
export const PRINCIPAL_FAILURES_ANYWHERE = 10;
export const VERIFICATION_WINDOW_MS = 60_000;
// The retry hint when the host's wait is full or the principal holds its three places: nodeWebhookSender's 5 s timeout, by when a verification in flight has ended.
export const QUEUE_FULL_RETRY_MS = 5000;
// The most failed pairs, destination hosts, principals' failures at a host and principals' failures anywhere the verification limits remember.
const MAX_REMEMBERED = 10_000;
// setTimeout fires at once for longer delays; a longer grant re-arms when the timer fires early.
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;
// After a failed store read, the record of an unwatched subscription is read again this much later.
const SWEEP_RETRY_MS = 60_000;
// Work with no answer for longer than this since it started is treated as dropped, as Cloudflare Workers drop a finished request's I/O and timers; nodeWebhookSender gives up after 5 s.
export const STRANDED_AFTER_MS = 60_000;
// A retry whose timer is later than this was dropped with it.
const OVERDUE_MS = 1000;
// Stranded work is looked for at the next use, at most this often: on Cloudflare Workers no timer outlives the request that set it.
export const RECOVER_EVERY_MS = 1000;

const encoder = new TextEncoder();

export interface WebhookEngineOptions {
    readonly sender: WebhookSender;
    readonly store: WebhookSubscriptionStore;
    // Read at every send, so origins added later count.
    readonly trustedOrigins: ReadonlySet<string>;
    onerror(error: Error): void;
    // Whether this process watches the subscription (an expiry timer of its own); default none.
    readonly watches?: (id: string) => boolean;
    readonly now?: () => number;
    // The waits between attempts; default DEFAULT_RETRY_DELAYS_MS.
    readonly retryDelaysMs?: readonly number[];
    // Takes over the waits of event POSTs without a position; without it they wait in this process.
    readonly retryQueue?: (redelivery: WebhookRedelivery) => Promise<void>;
    // Called at each change busy may have followed: a message left its slot, wait or retry, a control body or hand-off ended, or state was dropped.
    readonly onchange?: () => void;
}

// Where a message is: waiting for a slot, holding one while an attempt is in flight, waiting for its retry, parked while delivery is suspended, or acknowledged, abandoned or handed off.
type Place = 'waiting' | 'running' | 'retrying' | 'parked' | 'done';

// The record an event POST was signed with and the body it carried.
interface Sent {
    readonly record: WebhookSubscriptionRecord;
    readonly body: string;
}

// One attempt of a message, from when it took its slot: then the controller of its POST, made in the request that sends it, and what it sent.
interface Attempt {
    readonly startedAt: number;
    controller?: AbortController;
    sent?: Sent;
}

// One event POST to one subscription, under one webhook-id until it is acknowledged, abandoned or handed off.
interface Message {
    readonly webhookId: string;
    readonly occurrence: EventOccurrence;
    // The subscription's position after this event.
    readonly position: string | null;
    attempts: number;
    place: Place;
    // The attempt that holds its slot.
    attempt?: Attempt;
    retry?: ReturnType<typeof setTimeout>;
    // When that retry is due.
    dueAt?: number;
}

// One control body to one subscription, under one webhook-id until it is answered or abandoned; it never touches the watermark.
interface Control {
    readonly record: WebhookSubscriptionRecord;
    readonly webhookId: string;
    // The body of each attempt.
    body: () => WebhookControlBody;
    // A gap body: no attempt starts while one of the subscription's event POSTs is in flight.
    readonly idleOnly: boolean;
    // The controller of its latest send, made in the request that sends it, which stopping the body aborts; and when that send started, while it awaits an answer.
    controller?: AbortController;
    sentAt?: number;
    attempts: number;
    last?: WebhookSendOutcome;
    retry?: ReturnType<typeof setTimeout>;
    // When that retry is due.
    dueAt?: number;
    // Called with its last answer once it ends: a direct call, as Cloudflare Workers drop a promise's continuations once the request that made it has ended.
    readonly ended: (outcome: WebhookSendOutcome | undefined) => void;
}

// A hand-off of `redelivery` under way: a call to the host's queue, or an attempt this process makes itself after the timer of its wait.
interface HandOff {
    readonly redelivery: WebhookRedelivery;
    // The queue call: when it was made, whether redeliver() made it for its own attempt, and how recovery stops waiting for it.
    call?: { readonly startedAt: number; readonly own: boolean; readonly giveUp: (error: Error) => void };
    // The wait: its timer and when that is due.
    timer?: ReturnType<typeof setTimeout>;
    dueAt?: number;
    // The attempt: when it started, and the controller of its POST.
    startedAt?: number;
    controller?: AbortController;
}

// One subscription's events abandoned since the last report and the latest of them, when that report went out, and the timer of the next.
interface AbandonReports {
    readonly id: string;
    abandoned: number;
    lastAbandoned?: string;
    reportedAt?: number;
    report?: ReturnType<typeof setTimeout>;
}

// The redeliveries this process makes itself for one subscription that wait out their delay, oldest first, and the reports of those abandoned past the cap.
interface Fallbacks extends AbandonReports {
    readonly waiting: HandOff[];
}

// The attempts of one minute of the suspension window, and how many of them failed.
interface MinuteCount {
    readonly minute: number;
    attempts: number;
    failures: number;
}

// What this process holds for one subscription it delivers to.
interface Tracked {
    readonly id: string;
    // Every event at or before this position is acknowledged or abandoned.
    watermark: string | null;
    // Messages not yet acknowledged, abandoned or handed off, in position order.
    readonly pending: Message[];
    // How many messages hold a slot, and the messages waiting for one: first attempts in position order, each retry once it is due.
    running: number;
    waiting: Message[];
    // How many messages wait out a retry delay.
    retrying: number;
    // Messages that came due while delivery was suspended, oldest first.
    parked: Message[];
    active: boolean;
    // The record's expiresAt when delivery was suspended; a later one means a refresh, on any replica, since.
    suspendedExpiresAt?: number;
    // Events abandoned since the last report and the latest of them, when that report went out, and the timer of the next.
    abandoned: number;
    lastAbandoned?: string;
    reportedAt?: number;
    report?: ReturnType<typeof setTimeout>;
    lastDeliveryAt: string | null;
    lastError: DeliveryErrorCategory | null;
    // The first failure since the last acknowledgement.
    failedSince?: string;
    // The attempts of the last SUSPENSION_WINDOW_MINUTES minutes, one count per minute that had any, oldest first.
    window: MinuteCount[];
    // For a subscription this process does not watch: the `createdAt` of the record it delivers to, and the next read of that record.
    createdAt?: number;
    sweep?: ReturnType<typeof setTimeout>;
    // Marks of events lost to the subscriber, as a running total, and the total the subscriber has been told of; an acknowledged gap envelope tells it of the marks made before its body was built.
    marked: number;
    told: number;
    // The watermark the last `truncated: true` refresh answer carried, since the last mark, and whether that refresh carried another cursor: only then does a refresh with it show the answer arrived.
    answered?: { readonly cursor: string | null; readonly proves: boolean };
    // The mark made when this process began delivering to a subscription created before it started (a process before it may have held undelivered events); told once `told` reaches it.
    restart?: number;
    // A gap envelope is in flight.
    signalling: boolean;
    // A position advance() asked for while messages were pending; the watermark moves to it once none is, unless a later delivery came first.
    advanceTo?: { readonly position: string | null };
    // Gap attempts waiting for the event POSTs in flight to settle.
    idle: Array<() => void>;
    // Callers waiting for every message to settle (whenIdle).
    drained: Array<() => void>;
}

// One `principal\0url` handshake in flight: the subscribes waiting for it, and `fail`, which settles it at once. No signal is kept, as its callers may come in different Cloudflare Workers requests.
interface Handshake {
    readonly done: Promise<void>;
    readonly fail: (error: unknown) => void;
    callers: number;
    // Set once every subscribe waiting for it was cancelled, with the last one's reason.
    abandoned?: { readonly reason: unknown };
    // While it waits for the host's slot: takes it out of the queue at once.
    leave?: () => void;
}

// A verification POST in flight: when it started, and how recovery gives up on it.
interface Verifying {
    readonly startedAt: number;
    readonly giveUp: () => void;
}

// One destination host's verification POSTs: the principal whose verification holds the slot, the verifications waiting for it (oldest first) with their principals, and the send times of the last window, oldest first.
interface HostVerifications {
    holder: string | undefined;
    readonly waiting: Array<{ readonly principal: string; resolve(): void; reject(error: unknown): void }>;
    readonly sent: number[];
}

// `times` (oldest first) without those at or before `start`, which it drops from its front.
function since(times: number[], start: number): number[] {
    while (times[0] !== undefined && times[0] <= start) times.shift();
    return times;
}

// How long until fewer than `limit` of `times` (oldest first, all after `start`) are in the window; `undefined` while fewer are.
function untilBelow(times: number[], limit: number, start: number): number | undefined {
    return times.length >= limit ? times[times.length - limit]! - start : undefined;
}

// The key of one principal's verifications to the lower-cased destination hostname of `url`.
function hostKeyOf(principal: string, url: string): string {
    return `${principal}\u0000${new URL(url).hostname.toLowerCase()}`;
}

// Adds `key` to `map`, first dropping the entries `stale` says are done from its front, where the oldest are; at MAX_REMEMBERED it drops every such entry, then the oldest.
function remember<V>(map: Map<string, V>, key: string, value: V, stale: (held: V) => boolean): void {
    map.delete(key);
    for (const [held, entry] of map) {
        if (!stale(entry)) break;
        map.delete(held);
    }
    if (map.size >= MAX_REMEMBERED) {
        for (const [held, entry] of map) if (stale(entry)) map.delete(held);
        if (map.size >= MAX_REMEMBERED) map.delete(map.keys().next().value!);
    }
    map.set(key, value);
}

// Records a failed verification at `now` under `key`, keeping only the window's.
function noteFailure(failures: Map<string, number[]>, key: string, now: number): void {
    const start = now - VERIFICATION_WINDOW_MS;
    const times = since(failures.get(key) ?? [], start);
    times.push(now);
    remember(failures, key, times, held => (held.at(-1) ?? start) <= start);
}

// Retry timers never keep the process alive on their own.
function unref(timer: ReturnType<typeof setTimeout>): ReturnType<typeof setTimeout> {
    (timer as { unref?: () => void }).unref?.();
    return timer;
}

export function byteLength(text: string): number {
    return encoder.encode(text).byteLength;
}

export function isSuccess(status: number): boolean {
    return status >= 200 && status < 300;
}

export function isRetryable(outcome: WebhookSendOutcome): boolean {
    return 'error' in outcome || (!isSuccess(outcome.status) && !FINAL_STATUSES.has(outcome.status));
}

function toError(error: unknown): Error {
    return error instanceof Error ? error : new Error(String(error));
}

// The eventId of a handed-off event body, for a report.
function eventIdOf(body: string): string {
    try {
        return String((JSON.parse(body) as { eventId?: unknown } | null)?.eventId);
    } catch {
        return 'undefined';
    }
}

// The bytes of a `whsec_` secret; records and subscribe requests carry only valid ones.
function signingKey(secret: string): Uint8Array {
    const key = parseWebhookSecret(secret);
    if (key === undefined) throw new TypeError('a webhook secret is not a Standard Webhooks secret (whsec_ and base64 of 24 to 64 bytes)');
    return key;
}

// The record's secret, and its previous one during the rotation grace window.
export function secretsOf(record: WebhookSubscriptionRecord, now: number): string[] {
    const previous = record.previousSecret;
    return previous !== undefined && now < previous.expiresAt ? [record.secret, previous.secret] : [record.secret];
}

export async function signedHeaders(
    subscriptionId: string,
    secrets: readonly string[],
    webhookId: string,
    body: string,
    now: number
): Promise<Record<string, string>> {
    const timestamp = Math.floor(now / 1000);
    const signature = await signWebhook(
        secrets.map(secret => signingKey(secret)),
        webhookId,
        timestamp,
        body
    );
    return {
        'Content-Type': 'application/json',
        'webhook-id': webhookId,
        'webhook-timestamp': String(timestamp),
        'webhook-signature': signature,
        [WEBHOOK_SUBSCRIPTION_ID_HEADER]: subscriptionId
    };
}

// A single-use verification challenge: base64url of 32 random bytes.
export function challengeNonce(): string {
    let binary = '';
    for (const byte of globalThis.crypto.getRandomValues(new Uint8Array(32))) binary += String.fromCodePoint(byte);
    return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

// Whether a verification answer is a 2xx whose JSON body echoes the challenge.
export function echoes(outcome: { status: number; body: string }, challenge: string): boolean {
    if (!isSuccess(outcome.status)) return false;
    let echoed: unknown;
    try {
        echoed = (JSON.parse(outcome.body) as { challenge?: unknown } | null)?.challenge;
    } catch {
        return false;
    }
    return typeof echoed === 'string' && timingSafeEqualString(echoed, challenge);
}

export function verificationError(reason: DeliveryErrorCategory): EventsError {
    return new EventsError('callbackEndpointError', `Webhook endpoint verification failed: ${reason}`, { reason });
}

// Settles as `promise` does, or rejects with its reason once `signal` aborts.
export function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
    if (signal === undefined) return promise;
    return new Promise<T>((resolve, reject) => {
        const abort = (): void => reject(signal.reason);
        if (signal.aborted) abort();
        signal.addEventListener('abort', abort, { once: true });
        promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    });
}

// Aborts `controller`; Cloudflare Workers throw for one made in another request, and what it served has ended either way.
export function abortQuietly(controller: AbortController | undefined, reason?: unknown): void {
    try {
        controller?.abort(reason);
    } catch {
        // Its send's late answer, or its hook's work, is ignored once it ends.
    }
}

// Whether stranded work is looked for again at `now`: at most once per RECOVER_EVERY_MS, and at once after the clock went back.
export function recoveryDue(last: number | undefined, now: number): boolean {
    return last === undefined || now < last || now - last >= RECOVER_EVERY_MS;
}

export function verificationLimit(retryAfterMs: number): EventsError {
    return new EventsError('resourceExhausted', 'Too many webhook endpoint verifications', {
        limit: 'verification',
        retryAfterMs
    });
}

// Sends webhook POSTs: endpoint verification, signed event deliveries with per-message retries and the watermark cursor, and control bodies.
export class WebhookEngine {
    readonly #sender: WebhookSender;
    readonly #store: WebhookSubscriptionStore;
    readonly #trustedOrigins: ReadonlySet<string>;
    readonly #onerror: (error: Error) => void;
    readonly #watches: (id: string) => boolean;
    readonly #now: () => number;
    // The waits between the attempts of a message or control body, copied so a later change to the caller's array does not reach it.
    readonly #retryDelaysMs: readonly number[];
    readonly #retryQueue: ((redelivery: WebhookRedelivery) => Promise<void>) | undefined;
    readonly #onchange: () => void;
    readonly #tracked = new Map<string, Tracked>();
    readonly #handOffs = new Set<HandOff>();
    // By subscription id; they count towards its MAX_HELD_MESSAGES.
    readonly #fallbacks = new Map<string, Fallbacks>();
    readonly #controls = new Set<Control>();
    // Each verified `principal\0url` with the subscription ids it covers; it lasts while one of them does.
    readonly #verified = new Map<string, Set<string>>();
    readonly #verifiedKeyOf = new Map<string, string>();
    // Each `principal\0url` handshake in flight, which another subscribe of the pair waits for.
    readonly #handshakes = new Map<string, Handshake>();
    // Each `principal\0url` whose verification failed lately: the failure, and until when it is answered without a POST.
    readonly #failed = new Map<string, { readonly reason: DeliveryErrorCategory; readonly until: number }>();
    // By lower-cased destination hostname (SEP-3415: rate-limited per destination host).
    readonly #hosts = new Map<string, HostVerifications>();
    // By `principal\0hostname`: when the principal's verifications to the host failed in the last window, oldest first.
    readonly #hostFailures = new Map<string, number[]>();
    // By principal, across hosts: how many of its verifications wait for a host or are being sent (none is no entry), and when its verifications failed in the last window, oldest first.
    readonly #principalHeld = new Map<string, number>();
    readonly #principalFailures = new Map<string, number[]>();
    // The controllers of the verification and redelivery sends in flight; clear() aborts them and starts a new set, which tells a send that it outlived the clear.
    #lifetime = new Set<AbortController>();
    readonly #verifying = new Set<Verifying>();
    // When this engine started, or clear() started it again as a restart would; a reading of 0 waits for the first use, as deployed Cloudflare Workers read 0 from the clock at module scope.
    #startedAt: number | undefined;
    // When stranded work was last looked for.
    #recoveredAt: number | undefined;
    // How long work goes unanswered before recovery gives up on it; the test hook shortens it.
    #strandedAfterMs = STRANDED_AFTER_MS;

    constructor(options: WebhookEngineOptions) {
        this.#sender = options.sender;
        this.#store = options.store;
        this.#trustedOrigins = options.trustedOrigins;
        this.#onerror = options.onerror;
        this.#watches = options.watches ?? (() => false);
        this.#now = options.now ?? (() => Date.now());
        this.#retryDelaysMs = Object.freeze([...(options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS)]);
        this.#retryQueue = options.retryQueue;
        this.#onchange = options.onchange ?? (() => {});
        this.#startedAt = this.#now() || undefined;
    }

    // Subscriptions this process holds delivery state for.
    get size(): number {
        return this.#tracked.size;
    }

    // The failed pairs, destination hosts, principals' failures at a host, principals with verifications under way and principals' failures anywhere the verification limits hold.
    get remembered(): {
        readonly failed: number;
        readonly hosts: number;
        readonly hostFailures: number;
        readonly principalsHeld: number;
        readonly principalFailures: number;
    } {
        return {
            failed: this.#failed.size,
            hosts: this.#hosts.size,
            hostFailures: this.#hostFailures.size,
            principalsHeld: this.#principalHeld.size,
            principalFailures: this.#principalFailures.size
        };
    }

    // Subscriptions with redeliveries this process makes itself waiting, or a report of them due.
    get fallbackSubscriptions(): number {
        return this.#fallbacks.size;
    }

    // The per-minute counts the suspension windows hold, across subscriptions: at most SUSPENSION_WINDOW_MINUTES each.
    get windowMinutes(): number {
        let minutes = 0;
        for (const tracked of this.#tracked.values()) minutes += tracked.window.length;
        return minutes;
    }

    // Whether a message waits for a slot, holds one or waits out a retry, a control body is queued, or a hand-off is under way; parked messages do not count. Recovers stranded work first, so none keeps it true for good.
    get busy(): boolean {
        this.#recover();
        if (this.#controls.size > 0 || this.#handOffs.size > 0) return true;
        for (const tracked of this.#tracked.values()) if (tracked.running + tracked.waiting.length + tracked.retrying > 0) return true;
        return false;
    }

    // One attempt, which the subscribe call waits for, after the host's verification in flight; throws `callbackEndpointError` with the failure category as `data.reason`, or `resourceExhausted` at the host's limit, when the principal holds its places, or once its verifications failed too often at the host or anywhere.
    async verify(principal: string, url: string, secret: string, subscriptionId: string, signal?: AbortSignal): Promise<void> {
        this.#use();
        const key = `${principal}\u0000${url}`;
        if (!this.#verified.has(key)) await this.#verifyPair(principal, key, url, secret, subscriptionId, signal);
        let covered = this.#verified.get(key);
        if (covered === undefined) {
            covered = new Set();
            this.#verified.set(key, covered);
        }
        covered.add(subscriptionId);
        this.#verifiedKeyOf.set(subscriptionId, key);
    }

    // Starts the subscription's watermark at `startCursor`, dropping whatever this process held for it.
    track(id: string, startCursor: string | null): void {
        this.#use();
        this.#drop(id);
        this.#start(id, startCursor);
    }

    // Queues one event POST and returns; calls for one subscription come in position order, and `seed` starts the watermark of an untracked id.
    deliver(record: WebhookSubscriptionRecord, occurrence: EventOccurrence, position: string | null, seed: string | null): void {
        this.#use();
        const tracked = this.#trackedFor(record, seed);
        tracked.advanceTo = undefined;
        const message: Message = { webhookId: generateWebhookId(), occurrence, position, attempts: 0, place: 'waiting' };
        tracked.pending.push(message);
        this.#queue(tracked, message, record);
    }

    // Marks events lost before they reached this engine (a fan-out past its cap); `seed` starts the watermark of an untracked id.
    markGap(record: WebhookSubscriptionRecord, seed: string | null): void {
        this.#use();
        this.#mark(this.#trackedFor(record, seed));
    }

    // Queues a control body, retried like an event, and resolves with its last answer (`undefined` without one); request paths must not await it.
    sendControl(record: WebhookSubscriptionRecord, body: WebhookControlBody): Promise<WebhookSendOutcome | undefined> {
        this.#use();
        return new Promise(resolve => this.#queueControl(record, body.type, () => body, false, resolve));
    }

    // Marks a loss the caller found (a truncated `check` page; `seed` starts the watermark of an untracked id) and sends its `gap` body at once, as one goes after an acknowledged delivery: the mark stays until the subscriber is told.
    sendGap(record: WebhookSubscriptionRecord, seed: string | null): void {
        this.#use();
        const tracked = this.#trackedFor(record, seed);
        this.#mark(tracked);
        this.#signalGap(tracked, record);
    }

    // One attempt of a handed-off event POST, under its webhook-id with the record's current secrets; it never touches delivery state. Rejects when the store does, or when its hand-back to the queue rejects or is given up on.
    redeliver(redelivery: WebhookRedelivery): Promise<void> {
        this.#use();
        return this.#redeliver(redelivery);
    }

    watermark(id: string): string | null | undefined {
        this.#use();
        return this.#tracked.get(id)?.watermark;
    }

    // Whether a refresh with `cursor` answers `truncated: true`: every refresh does while events lost since the subscriber was last told are marked, until one carries the watermark such an answer carried to a refresh with another cursor.
    answerGap(id: string, cursor: string | null): boolean {
        this.#use();
        const tracked = this.#tracked.get(id);
        if (tracked === undefined || tracked.told === tracked.marked) return false;
        const { answered, watermark } = tracked;
        // A type without replay has no position to have skipped past (SEP-3415: `truncated` stays false).
        if (watermark === null || (answered?.proves === true && cursor === answered.cursor)) {
            this.#told(tracked, tracked.marked);
            return false;
        }
        // A refresh that already carried the watermark cannot tell a lost answer from a received one, so only a gap envelope clears the mark then.
        tracked.answered = { cursor: watermark, proves: cursor !== watermark };
        return true;
    }

    // A refresh answered `truncated: true` at the watermark, which tells the subscriber of every loss marked so far.
    gapAnswered(id: string): void {
        this.#use();
        const tracked = this.#tracked.get(id);
        if (tracked !== undefined) this.#told(tracked, tracked.marked);
    }

    // Whether the subscriber was already told of the gap this process marked as it began delivering to a subscription created before it started.
    restartTold(id: string): boolean {
        this.#use();
        const tracked = this.#tracked.get(id);
        return tracked?.restart !== undefined && tracked.told >= tracked.restart;
    }

    // Moves the watermark to `position`, at once or once the pending messages settle, so a quiet upstream or a skipped event still advances it; it never passes an unsettled message, and starts no state for an untracked id.
    advance(id: string, position: string | null): void {
        this.#use();
        const tracked = this.#tracked.get(id);
        if (tracked === undefined) return;
        if (tracked.pending.length === 0) tracked.watermark = position;
        else tracked.advanceTo = { position };
    }

    // Calls `listener` once no message of the subscription awaits an answer: at once when none does or the id is untracked, and on a drop.
    whenIdle(id: string, listener: () => void): void {
        this.#use();
        const tracked = this.#tracked.get(id);
        if (tracked === undefined || tracked.pending.length === 0) listener();
        else tracked.drained.push(listener);
    }

    status(id: string): DeliveryStatus | undefined {
        this.#use();
        const tracked = this.#tracked.get(id);
        if (tracked === undefined) return undefined;
        const { active, lastDeliveryAt, lastError, failedSince } = tracked;
        return failedSince === undefined ? { active, lastDeliveryAt, lastError } : { active, lastDeliveryAt, lastError, failedSince };
    }

    // Reactivates a suspended subscription and retries the messages that waited, in position order as slots free.
    resume(id: string): void {
        this.#use();
        const tracked = this.#tracked.get(id);
        if (tracked !== undefined && !tracked.active) this.#resume(tracked);
    }

    #resume(tracked: Tracked): void {
        tracked.active = true;
        tracked.suspendedExpiresAt = undefined;
        tracked.window = [];
        const parked = new Set(tracked.parked);
        tracked.parked = [];
        // Parked messages go first, in position order.
        const resumed = tracked.pending.filter(message => parked.has(message));
        for (const message of resumed) message.place = 'waiting';
        tracked.waiting = [...resumed, ...tracked.waiting];
        this.#fill(tracked);
    }

    // Drops the subscription's delivery state and stops its control bodies; its last subscription also drops a (principal, url) verification.
    forget(id: string): void {
        this.#use();
        this.#drop(id);
        for (const control of this.#controls) if (control.record.id === id) this.#stopControl(control);
        const key = this.#verifiedKeyOf.get(id);
        if (key === undefined) return;
        this.#verifiedKeyOf.delete(id);
        const covered = this.#verified.get(key);
        if (covered === undefined) return;
        covered.delete(id);
        if (covered.size === 0) this.#verified.delete(key);
    }

    // Sets how long work goes unanswered before recovery gives up on it, for tests.
    strandAfter(ms: number): void {
        this.#strandedAfterMs = ms;
    }

    // Drops all in-memory state, as a process restart would.
    clear(): void {
        for (const id of this.#tracked.keys()) this.#drop(id);
        for (const control of this.#controls) this.#stopControl(control);
        for (const handOff of this.#handOffs) clearTimeout(handOff.timer);
        this.#handOffs.clear();
        for (const fallbacks of this.#fallbacks.values()) clearTimeout(fallbacks.report);
        this.#fallbacks.clear();
        this.#verified.clear();
        this.#verifiedKeyOf.clear();
        this.#handshakes.clear();
        this.#failed.clear();
        for (const host of this.#hosts.values())
            for (const waiter of host.waiting.splice(0)) waiter.reject(verificationLimit(QUEUE_FULL_RETRY_MS));
        this.#hosts.clear();
        this.#hostFailures.clear();
        this.#principalHeld.clear();
        this.#principalFailures.clear();
        this.#verifying.clear();
        for (const controller of this.#lifetime) abortQuietly(controller);
        this.#lifetime = new Set();
        this.#startedAt = this.#now() || undefined;
        this.#recoveredAt = undefined;
        this.#notify();
    }

    // Every public method calls it first, except clear() and the getters: it takes the start time and recovers stranded work.
    #use(): void {
        this.#startTime();
        this.#recover();
    }

    // The start time, taken at the first use when the clock read 0 at construction or clear().
    #startTime(): number {
        return (this.#startedAt ??= this.#now());
    }

    // Gives up on work the runtime dropped unsettled, at most once per RECOVER_EVERY_MS: an attempt or verification unanswered for more than STRANDED_AFTER_MS fails as a timeout (an attempt stuck on its store read is retried in this process), a queue call unsettled that long is handled as a rejected hand-off, and a wait more than OVERDUE_MS late ends now.
    #recover(): void {
        const now = this.#now();
        if (!recoveryDue(this.#recoveredAt, now)) return;
        this.#recoveredAt = now;
        for (const tracked of this.#tracked.values()) {
            // Only messages holding a slot or waiting out a retry can be stranded.
            if (tracked.running + tracked.retrying === 0) continue;
            // Settling a message shifts the list, so this walks a copy.
            const messages = [...tracked.pending];
            for (const message of messages) {
                // A report it made may have dropped the subscription.
                if (!this.#isCurrent(tracked)) break;
                const { attempt } = message;
                if (message.place === 'running' && attempt !== undefined && now - attempt.startedAt > this.#strandedAfterMs) {
                    const { sent } = attempt;
                    // The attempt stops being the message's, so its late answer is ignored; one stuck on its store read is no failure of the receiver, and retries here.
                    abortQuietly(attempt.controller);
                    if (sent === undefined) {
                        this.#retry(tracked, message);
                        continue;
                    }
                    // As a sender's timeout.
                    this.#observe(tracked, { error: 'timeout' });
                    if (!tracked.active) tracked.suspendedExpiresAt ??= sent.record.expiresAt;
                    this.#retry(tracked, message, sent);
                } else if (message.place === 'retrying' && now - message.dueAt! > OVERDUE_MS) {
                    clearTimeout(message.retry);
                    this.#retryDue(tracked, message);
                }
            }
        }
        for (const control of this.#controls) {
            if (control.sentAt !== undefined && now - control.sentAt > this.#strandedAfterMs) {
                // Its late answer is ignored, as the send is no longer the body's latest.
                abortQuietly(control.controller);
                control.controller = undefined;
                control.last = { error: 'timeout' };
                this.#retryControl(control);
            } else if (control.dueAt !== undefined && now - control.dueAt > OVERDUE_MS) {
                clearTimeout(control.retry);
                this.#sendControl(control);
            }
        }
        for (const fallbacks of this.#fallbacks.values()) {
            // Redelivering one takes it out of the list, so this walks a copy.
            const waiting = [...fallbacks.waiting];
            for (const handOff of waiting) {
                if (now - handOff.dueAt! <= OVERDUE_MS) continue;
                clearTimeout(handOff.timer);
                this.#redeliverNow(fallbacks, handOff);
            }
        }
        for (const handOff of this.#handOffs) {
            const { call, startedAt, redelivery } = handOff;
            if (call !== undefined && now - call.startedAt > this.#strandedAfterMs) {
                // As a rejected hand-off; the call's late settle is ignored.
                this.#endHandOff(handOff);
                const error = new Error(
                    `webhook subscription ${redelivery.subscriptionId}: the webhookRetryQueue call for event ${eventIdOf(redelivery.body)} did not settle within ${this.#strandedAfterMs} ms`
                );
                if (!call.own) {
                    this.#onerror(error);
                    this.#redeliverLater(redelivery);
                }
                call.giveUp(error);
            } else if (startedAt !== undefined && now - startedAt > this.#strandedAfterMs) {
                // As an attempt that timed out: handed off again while a wait is left; its late answer is ignored.
                abortQuietly(handOff.controller);
                if (handOff.controller !== undefined) this.#lifetime.delete(handOff.controller);
                this.#endHandOff(handOff);
                void this.#redeliverAgain(redelivery);
            }
        }
        for (const verifying of this.#verifying) if (now - verifying.startedAt > this.#strandedAfterMs) verifying.giveUp();
    }

    // Tells onchange to look at busy again: a message left its slot, wait or retry, a control body or hand-off ended, or state was dropped.
    #notify(): void {
        this.#onchange();
    }

    // The pair's handshake in flight, or a new one; `signal` (the subscribe request's) stops this caller waiting for it.
    async #verifyPair(
        principal: string,
        key: string,
        url: string,
        secret: string,
        subscriptionId: string,
        signal: AbortSignal | undefined
    ): Promise<void> {
        const handshake = this.#handshakes.get(key) ?? this.#startHandshake(principal, key, url, secret, subscriptionId);
        handshake.callers += 1;
        let cancelled: { readonly reason: unknown } | undefined;
        try {
            await new Promise<void>((resolve, reject) => {
                handshake.done.then(resolve, reject);
                if (signal === undefined) return;
                // The signal is touched here and by its abort event, in this request only: the handshake may settle in another Cloudflare Workers request, so the listener is never removed.
                const leave = (): void => {
                    cancelled = { reason: signal.reason };
                    reject(signal.reason);
                };
                if (signal.aborted) leave();
                else signal.addEventListener('abort', leave, { once: true });
            });
        } finally {
            handshake.callers -= 1;
            if (handshake.callers === 0 && cancelled !== undefined) {
                handshake.abandoned = cancelled;
                handshake.leave?.();
            }
        }
    }

    // A new handshake for the pair, which forgets itself once it settles.
    #startHandshake(principal: string, key: string, url: string, secret: string, subscriptionId: string): Handshake {
        let settle!: { readonly resolve: () => void; readonly reject: (error: unknown) => void };
        const done = new Promise<void>((resolve, reject) => (settle = { resolve, reject }));
        const handshake: Handshake = { done, fail: settle.reject, callers: 0 };
        const forget = (): void => {
            if (this.#handshakes.get(key) === handshake) this.#handshakes.delete(key);
        };
        done.then(forget, forget);
        this.#handshakes.set(key, handshake);
        this.#handshake(principal, key, url, secret, subscriptionId, handshake).then(settle.resolve, settle.reject);
        return handshake;
    }

    // One verification POST, unless a failure of the pair is still remembered, the host, the principal's places (at any hosts) or its failures (at the host or anywhere) are at their limit, or every subscribe waiting for it was cancelled while it queued. Recovery fails it as a timeout once it has had no answer for more than STRANDED_AFTER_MS.
    async #handshake(
        principal: string,
        key: string,
        url: string,
        secret: string,
        subscriptionId: string,
        handshake: Handshake
    ): Promise<void> {
        const failed = this.#failed.get(key);
        if (failed !== undefined && this.#now() < failed.until) throw verificationError(failed.reason);
        this.#failed.delete(key);
        const hostKey = hostKeyOf(principal, url);
        const host = await this.#claimHost(principal, hostKey, url, handshake);
        const lifetime = this.#lifetime;
        const controller = new AbortController();
        lifetime.add(controller);
        let ended = false;
        // Ends the POST once, answered or given up on: a failure is remembered and counted unless clear() cut the send, and the host's slot and the principal's place are freed.
        const end = (reason: DeliveryErrorCategory | undefined): boolean => {
            if (ended) return false;
            ended = true;
            this.#verifying.delete(verifying);
            lifetime.delete(controller);
            if (reason !== undefined && lifetime === this.#lifetime) {
                const now = this.#now();
                remember(this.#failed, key, { reason, until: now + FAILED_VERIFICATION_MS }, held => held.until <= this.#now());
                noteFailure(this.#hostFailures, hostKey, now);
                noteFailure(this.#principalFailures, principal, now);
            }
            this.#releaseHost(host);
            this.#hold(principal, -1);
            return true;
        };
        const verifying: Verifying = {
            startedAt: this.#now(),
            giveUp: () => {
                abortQuietly(controller);
                if (end('timeout')) handshake.fail(verificationError('timeout'));
            }
        };
        this.#verifying.add(verifying);
        let reason: DeliveryErrorCategory | undefined;
        let answered = false;
        try {
            const challenge = challengeNonce();
            const body = JSON.stringify({ type: 'verification', challenge });
            const outcome = await this.#post(
                url,
                subscriptionId,
                [secret],
                generateWebhookId('verification'),
                body,
                controller.signal
            ).catch((error: unknown): WebhookSendOutcome => {
                // A sender, or signing, that rejects is reported and fails the verification as a refused connection.
                if (!ended) this.#onerror(toError(error));
                return { error: 'connection_refused' };
            });
            if ('error' in outcome) reason = outcome.error;
            else if (!echoes(outcome, challenge)) reason = 'challenge_failed';
        } finally {
            answered = end(reason);
        }
        // An answer after recovery gave up on the POST changes nothing: the handshake already failed as a timeout.
        if (answered && reason !== undefined) throw verificationError(reason);
    }

    // Waits for the host's one verification slot, leaving the queue once every subscribe waiting for the handshake was cancelled, then counts the POST; throws `resourceExhausted` with a retry hint when the wait or the window is full, the principal already holds its places (at any hosts), or its verifications failed too often at the host or anywhere. The place it takes is held until the slot is released.
    async #claimHost(principal: string, hostKey: string, url: string, handshake: Handshake): Promise<HostVerifications> {
        const name = new URL(url).hostname.toLowerCase();
        const host = this.#hosts.get(name) ?? { holder: undefined, waiting: [], sent: [] };
        const windowStart = this.#now() - VERIFICATION_WINDOW_MS;
        // Remembered again at every use, so the least recently used host, the first to go stale, is at the front.
        remember(this.#hosts, name, host, held => held.holder === undefined && (held.sent.at(-1) ?? windowStart) <= windowStart);
        const refused = this.#failuresRetry(principal, hostKey);
        if (refused !== undefined) throw verificationLimit(refused);
        if ((this.#principalHeld.get(principal) ?? 0) >= PRINCIPAL_VERIFICATIONS_AT_ONCE) throw verificationLimit(QUEUE_FULL_RETRY_MS);
        if (host.holder !== undefined && host.waiting.length >= VERIFICATIONS_PER_WINDOW) throw verificationLimit(QUEUE_FULL_RETRY_MS);
        this.#hold(principal, 1);
        try {
            if (host.holder === undefined) {
                host.holder = principal;
            } else {
                await this.#waitTurn(host, principal, handshake);
                // Handed the slot just as it was abandoned: pass it on without a POST.
                if (handshake.abandoned !== undefined) {
                    this.#releaseHost(host);
                    throw handshake.abandoned.reason;
                }
            }
            const now = this.#now();
            const start = now - VERIFICATION_WINDOW_MS;
            const sent = since(host.sent, start);
            // Its own verifications that failed while it waited count too.
            const retryAfterMs = sent.length >= VERIFICATIONS_PER_WINDOW ? sent[0]! - start : this.#failuresRetry(principal, hostKey);
            if (retryAfterMs !== undefined) {
                this.#releaseHost(host);
                throw verificationLimit(retryAfterMs);
            }
            sent.push(now);
            return host;
        } catch (error) {
            this.#hold(principal, -1);
            throw error;
        }
    }

    // How long until the principal may verify at the host again, once its verifications failed PRINCIPAL_FAILURES_PER_WINDOW times there or PRINCIPAL_FAILURES_ANYWHERE times in all in the window; `undefined` while it may.
    #failuresRetry(principal: string, hostKey: string): number | undefined {
        const start = this.#now() - VERIFICATION_WINDOW_MS;
        const atHost = untilBelow(since(this.#hostFailures.get(hostKey) ?? [], start), PRINCIPAL_FAILURES_PER_WINDOW, start);
        const anywhere = untilBelow(since(this.#principalFailures.get(principal) ?? [], start), PRINCIPAL_FAILURES_ANYWHERE, start);
        if (atHost === undefined || anywhere === undefined) return atHost ?? anywhere;
        return Math.max(atHost, anywhere);
    }

    // Counts one of the principal's verifications waiting for a host or being sent (`1`), or one that no longer is (`-1`).
    #hold(principal: string, change: 1 | -1): void {
        const held = (this.#principalHeld.get(principal) ?? 0) + change;
        if (held > 0) this.#principalHeld.set(principal, held);
        else this.#principalHeld.delete(principal);
    }

    // Resolves holding the slot, which #releaseHost hands over; rejects at once, out of the queue, once every subscribe waiting for the handshake was cancelled.
    #waitTurn(host: HostVerifications, principal: string, handshake: Handshake): Promise<void> {
        return new Promise<void>((resolve, reject) => {
            const waiter = {
                principal,
                resolve: () => {
                    handshake.leave = undefined;
                    resolve();
                },
                reject: (error: unknown) => {
                    handshake.leave = undefined;
                    reject(error);
                }
            };
            handshake.leave = () => {
                const index = host.waiting.indexOf(waiter);
                if (index !== -1) host.waiting.splice(index, 1);
                waiter.reject(handshake.abandoned!.reason);
            };
            host.waiting.push(waiter);
        });
    }

    // Hands the host's slot to the verification that waited longest, or frees it.
    #releaseHost(host: HostVerifications): void {
        const next = host.waiting.shift();
        host.holder = next?.principal;
        next?.resolve();
    }

    #start(id: string, watermark: string | null): Tracked {
        const tracked: Tracked = {
            id,
            watermark,
            pending: [],
            running: 0,
            waiting: [],
            retrying: 0,
            parked: [],
            active: true,
            abandoned: 0,
            lastDeliveryAt: null,
            lastError: null,
            window: [],
            marked: 0,
            told: 0,
            signalling: false,
            idle: [],
            drained: []
        };
        this.#tracked.set(id, tracked);
        return tracked;
    }

    // The subscription's state, started at `seed` when it has none; for one this process does not watch, a record created again since starts it again, as track() does on a create, and one created before this engine started begins with a gap mark.
    #trackedFor(record: WebhookSubscriptionRecord, seed: string | null): Tracked {
        const watched = this.#watches(record.id);
        let tracked = this.#tracked.get(record.id);
        if (!watched && tracked?.createdAt !== undefined && tracked.createdAt !== record.createdAt) {
            this.#drop(record.id);
            tracked = undefined;
        }
        if (tracked !== undefined) return tracked;
        tracked = this.#start(record.id, seed);
        if (!watched) {
            tracked.createdAt = record.createdAt;
            this.#sweepAt(tracked, record);
            // The process this one replaced, or the one beside it, may have held undelivered events.
            if (record.createdAt < this.#startTime()) {
                this.#mark(tracked);
                tracked.restart = tracked.marked;
            }
        }
        return tracked;
    }

    // A new loss: the subscriber has to be told again, even if a refresh answer told it of earlier ones.
    #mark(tracked: Tracked): void {
        tracked.marked += 1;
        tracked.answered = undefined;
    }

    // The subscriber was told of the marks up to the running total `through`; later ones stay.
    #told(tracked: Tracked, through: number): void {
        tracked.told = Math.max(tracked.told, through);
        if (tracked.told === tracked.marked) tracked.answered = undefined;
    }

    #drop(id: string): void {
        const tracked = this.#tracked.get(id);
        if (tracked === undefined) return;
        this.#tracked.delete(id);
        for (const message of tracked.pending) {
            clearTimeout(message.retry);
            abortQuietly(message.attempt?.controller);
        }
        clearTimeout(tracked.report);
        clearTimeout(tracked.sweep);
        // Gap attempts that waited on this state try again once the caller is done, unless forget() or clear() stopped them.
        for (const attempt of tracked.idle.splice(0)) queueMicrotask(attempt);
        for (const listener of tracked.drained.splice(0)) queueMicrotask(listener);
        this.#notify();
    }

    // Reads the record of a subscription this process does not watch again at its expiry, so its state goes once the subscription ends elsewhere.
    #sweepAt(tracked: Tracked, record: WebhookSubscriptionRecord): void {
        const delay = Math.min(Math.max(record.expiresAt - this.#now(), 0), MAX_TIMER_DELAY_MS);
        tracked.sweep = unref(setTimeout(() => void this.#sweep(tracked), delay));
    }

    // A record gone, expired or created again drops the state, unless it started again since; a later expiry re-arms; a watch begun since takes over.
    async #sweep(tracked: Tracked): Promise<void> {
        tracked.sweep = undefined;
        let record: WebhookSubscriptionRecord | undefined;
        try {
            record = await this.#store.get(tracked.id);
        } catch (error) {
            if (!this.#isCurrent(tracked)) return;
            this.#onerror(toError(error));
            tracked.sweep = unref(setTimeout(() => void this.#sweep(tracked), SWEEP_RETRY_MS));
            return;
        }
        if (!this.#isCurrent(tracked) || this.#watches(tracked.id)) return;
        if (record === undefined || record.expiresAt <= this.#now() || record.createdAt !== tracked.createdAt) this.forget(tracked.id);
        else this.#sweepAt(tracked, record);
    }

    #isCurrent(tracked: Tracked): boolean {
        return this.#tracked.get(tracked.id) === tracked;
    }

    // Whether `attempt` is still the message's: recovery, a drop or clear() may have given up on it, and its late answer is then ignored.
    #owns(tracked: Tracked, message: Message, attempt: Attempt): boolean {
        return this.#isCurrent(tracked) && message.attempt === attempt;
    }

    // Runs the message's next attempt in a free slot, or queues it behind the messages waiting; a message that waits reads the record when it starts.
    #queue(tracked: Tracked, message: Message, record?: WebhookSubscriptionRecord): void {
        if (tracked.running < MAX_IN_FLIGHT_PER_SUBSCRIPTION) {
            this.#begin(tracked, message, record);
            return;
        }
        message.place = 'waiting';
        tracked.waiting.push(message);
        this.#cap(tracked.id);
    }

    // Gives `message` a slot for one attempt.
    #begin(tracked: Tracked, message: Message, record?: WebhookSubscriptionRecord): void {
        message.place = 'running';
        const attempt: Attempt = { startedAt: this.#now() };
        message.attempt = attempt;
        tracked.running += 1;
        this.#attempt(tracked, message, attempt, record);
    }

    // Starts the messages that waited longest while a slot is free.
    #fill(tracked: Tracked): void {
        while (tracked.running < MAX_IN_FLIGHT_PER_SUBSCRIPTION) {
            const next = tracked.waiting.shift();
            if (next === undefined) return;
            this.#begin(tracked, next);
        }
    }

    // Moves the message to `place`; one whose attempt ends hands its slot to the message that waited longest.
    #release(tracked: Tracked, message: Message, place: 'retrying' | 'parked' | 'done'): void {
        const held = message.place === 'running';
        message.place = place;
        message.attempt = undefined;
        this.#notify();
        if (!held) return;
        tracked.running -= 1;
        this.#fill(tracked);
        if (tracked.running === 0) for (const attempt of tracked.idle.splice(0)) attempt();
    }

    // Past MAX_HELD_MESSAGES waiting, retrying or parked, counting the subscription's redeliveries waiting in this process, abandons the oldest of those redeliveries, else the oldest message by position.
    #cap(id: string): void {
        const tracked = this.#tracked.get(id);
        const fallbacks = this.#fallbacks.get(id);
        const messages = tracked === undefined ? 0 : tracked.waiting.length + tracked.retrying + tracked.parked.length;
        if (messages + (fallbacks?.waiting.length ?? 0) <= MAX_HELD_MESSAGES) return;
        const fallback = fallbacks?.waiting.shift();
        if (fallbacks !== undefined && fallback !== undefined) {
            clearTimeout(fallback.timer);
            this.#endHandOff(fallback);
            this.#report(fallbacks, eventIdOf(fallback.redelivery.body), PAST_THE_CAP);
            this.#forgetFallbacks(id);
            return;
        }
        // No redelivery waits here, so the messages alone are past the cap.
        const held = tracked!;
        const oldest = held.pending.find(
            message => message.place === 'waiting' || message.place === 'retrying' || message.place === 'parked'
        )!;
        if (oldest.place === 'retrying') {
            clearTimeout(oldest.retry);
            held.retrying -= 1;
        } else {
            const place = oldest.place === 'waiting' ? held.waiting : held.parked;
            place.splice(place.indexOf(oldest), 1);
        }
        this.#abandon(held, oldest, PAST_THE_CAP);
    }

    // Settles a message the engine gives up on, marks the loss and reports it.
    #abandon(tracked: Tracked, message: Message, reason: string): void {
        this.#settle(tracked, message);
        this.#mark(tracked);
        this.#report(tracked, message.occurrence.eventId, reason);
    }

    // Reports an abandoned event at once unless a report for the subscription went out in the last ABANDON_REPORT_INTERVAL_MS; then it counts towards the next.
    #report(reports: AbandonReports, eventId: string, reason: string): void {
        const now = this.#now();
        if (reports.report === undefined && (reports.reportedAt === undefined || now - reports.reportedAt >= ABANDON_REPORT_INTERVAL_MS)) {
            reports.reportedAt = now;
            this.#onerror(new Error(`webhook subscription ${reports.id}: abandoned event ${eventId} ${reason}`));
            return;
        }
        reports.abandoned += 1;
        reports.lastAbandoned = eventId;
        reports.report ??= unref(setTimeout(() => this.#reportAbandoned(reports), reports.reportedAt! + ABANDON_REPORT_INTERVAL_MS - now));
    }

    // Reports how many events were abandoned since the last report, and the latest.
    #reportAbandoned(reports: AbandonReports): void {
        const { abandoned, lastAbandoned } = reports;
        reports.report = undefined;
        reports.reportedAt = this.#now();
        reports.abandoned = 0;
        this.#onerror(
            new Error(
                `webhook subscription ${reports.id}: abandoned ${abandoned} more ${abandoned === 1 ? 'event' : 'events'} since the last report, the latest ${lastAbandoned}`
            )
        );
        this.#forgetFallbacks(reports.id);
    }

    // Runs one attempt off the caller's path; a failure before its POST, such as a store read that rejects, is reported and retried in this process.
    #attempt(tracked: Tracked, message: Message, attempt: Attempt, record?: WebhookSubscriptionRecord): void {
        this.#try(tracked, message, attempt, record).catch((error: unknown) => {
            if (!this.#owns(tracked, message, attempt)) return;
            this.#onerror(toError(error));
            this.#retry(tracked, message);
        });
    }

    async #try(tracked: Tracked, message: Message, attempt: Attempt, supplied: WebhookSubscriptionRecord | undefined): Promise<void> {
        message.attempts += 1;
        // A copy that looks expired may predate a refresh, so the store's record decides.
        const fresh = supplied !== undefined && supplied.expiresAt > this.#now() ? supplied : undefined;
        const record = fresh ?? (await this.#store.get(tracked.id));
        if (!this.#owns(tracked, message, attempt)) return;
        // A record gone from the store, or expired, ends what this process holds for the subscription.
        if (record === undefined || record.expiresAt <= this.#now()) {
            this.forget(tracked.id);
            return;
        }
        // A refresh served by another replica ends the suspension here too; one that recovery began during a store read counts from this record.
        if (!tracked.active && record.expiresAt > (tracked.suspendedExpiresAt ??= record.expiresAt)) this.#resume(tracked);
        if (!tracked.active) {
            // A parked message keeps this attempt for the resume.
            message.attempts -= 1;
            this.#park(tracked, message);
            return;
        }
        // Its own position once every event before it is settled (SEP-3415: cursor_N rides on event N then), else the watermark.
        const cursor = tracked.pending[0] === message ? message.position : tracked.watermark;
        const body = JSON.stringify({ ...message.occurrence, cursor });
        if (byteLength(body) > MAX_BODY_BYTES) {
            this.#onerror(
                new Error(
                    `webhook subscription ${tracked.id}: abandoned event ${message.occurrence.eventId}, whose body is over ${MAX_BODY_BYTES} bytes`
                )
            );
            this.#settle(tracked, message);
            this.#mark(tracked);
            return;
        }
        const sent: Sent = { record, body };
        attempt.sent = sent;
        attempt.controller = new AbortController();
        const outcome = await this.#post(
            record.url,
            record.id,
            secretsOf(record, this.#now()),
            message.webhookId,
            body,
            attempt.controller.signal
        ).catch((error: unknown): WebhookSendOutcome => {
            // A sender, or signing, that rejects is reported, and the attempt fails as a refused connection.
            if (this.#owns(tracked, message, attempt)) this.#onerror(toError(error));
            return { error: 'connection_refused' };
        });
        if (!this.#owns(tracked, message, attempt)) return;
        const retry = this.#observe(tracked, outcome);
        if (!tracked.active) tracked.suspendedExpiresAt ??= record.expiresAt;
        if (retry) {
            this.#retry(tracked, message, sent);
            return;
        }
        this.#settle(tracked, message);
        const status = 'status' in outcome ? outcome.status : undefined;
        // A 413 loses the event to the subscriber; a 410 is the receiver's own choice.
        if (status === 413) this.#mark(tracked);
        else if (status !== undefined && isSuccess(status)) this.#signalGap(tracked, record);
    }

    // Tells the subscriber, after a delivery it acknowledged or at once from sendGap(), that events were lost before the watermark, whatever refreshes answered; only an acknowledged envelope tells it, of the marks made before that attempt's body was built, and a failed one goes again after the next acknowledged delivery.
    #signalGap(tracked: Tracked, record: WebhookSubscriptionRecord): void {
        if (tracked.told === tracked.marked || tracked.signalling) return;
        // A type without replay has no position to have skipped past (SEP-3415: no gap for `cursor: null`).
        if (tracked.watermark === null) {
            this.#told(tracked, tracked.marked);
            return;
        }
        const fallback = tracked.watermark;
        let covered = tracked.marked;
        const body = (): WebhookControlBody => {
            covered = tracked.marked;
            return { type: 'gap', cursor: this.#tracked.get(record.id)?.watermark ?? fallback };
        };
        tracked.signalling = true;
        this.#queueControl(record, 'gap', body, true, outcome => {
            if (!this.#isCurrent(tracked)) return;
            tracked.signalling = false;
            if (outcome !== undefined && 'status' in outcome && isSuccess(outcome.status)) this.#told(tracked, covered);
        });
    }

    // Waits out the retry delay out of its slot, held under the cap, then queues the next attempt, or hands a POST `sent` without a position to the host's queue; after the last it abandons the message.
    #retry(tracked: Tracked, message: Message, sent?: Sent): void {
        const delay = this.#retryDelaysMs[message.attempts - 1];
        if (delay === undefined) {
            this.#abandon(tracked, message, `after ${message.attempts} failed attempts`);
            return;
        }
        // Only a message without a position may leave: with no cursor to hold back, later ones cannot pass it (SEP-3415: a cursor is a safe watermark). While delivery is suspended it stays, to park (SEP-3415: retries are suspended).
        if (
            sent !== undefined &&
            this.#retryQueue !== undefined &&
            message.position === null &&
            tracked.watermark === null &&
            tracked.active
        ) {
            this.#settle(tracked, message);
            const { record, body } = sent;
            const { webhookId, attempts } = message;
            void this.#handOff(
                { subscriptionId: record.id, createdAt: record.createdAt, webhookId, body, attempts, delayMs: delay },
                false
            );
            return;
        }
        // The retry is set up before the slot is handed on, so recovery run from a callback meanwhile finds it whole.
        tracked.retrying += 1;
        message.dueAt = this.#now() + delay;
        message.retry = unref(setTimeout(() => this.#retryDue(tracked, message), delay));
        this.#release(tracked, message, 'retrying');
        this.#cap(tracked.id);
    }

    // Queues the next attempt of a message whose retry delay is over.
    #retryDue(tracked: Tracked, message: Message): void {
        tracked.retrying -= 1;
        this.#queue(tracked, message);
    }

    // Hands `redelivery` to the host's queue, resolving once the call settles; without a queue this process redelivers it after its delay. A call that rejects or throws, or that recovery stops waiting for after STRANDED_AFTER_MS, is reported and redelivered from this process, or, for redeliver()'s own attempt (`own`), rejects with its error, so the host's queue delivers its message again. Each counts as busy until it ends.
    async #handOff(redelivery: WebhookRedelivery, own: boolean): Promise<void> {
        const queue = this.#retryQueue;
        if (queue === undefined) {
            this.#redeliverLater(redelivery);
            return;
        }
        let giveUp!: (error: Error) => void;
        const gaveUp = new Promise<never>((_resolve, reject) => (giveUp = reject));
        const handOff: HandOff = { redelivery, call: { startedAt: this.#now(), own, giveUp } };
        this.#handOffs.add(handOff);
        try {
            await Promise.race([queue(redelivery), gaveUp]);
        } catch (error) {
            if (own) throw error;
            // A queue call that clear() or recovery stopped waiting for leaves nothing behind.
            if (!this.#handOffs.has(handOff)) return;
            this.#onerror(toError(error));
            this.#redeliverLater(redelivery);
        } finally {
            this.#endHandOff(handOff);
        }
    }

    // Redelivers from this process once `delayMs` has passed, held under the subscription's cap while it waits.
    #redeliverLater(redelivery: WebhookRedelivery): void {
        const id = redelivery.subscriptionId;
        const fallbacks = this.#fallbacks.get(id) ?? { id, abandoned: 0, waiting: [] };
        this.#fallbacks.set(id, fallbacks);
        const handOff: HandOff = { redelivery, dueAt: this.#now() + redelivery.delayMs };
        this.#handOffs.add(handOff);
        fallbacks.waiting.push(handOff);
        handOff.timer = unref(setTimeout(() => this.#redeliverNow(fallbacks, handOff), redelivery.delayMs));
        this.#cap(id);
    }

    // Makes the attempt of a redelivery whose wait is over, busy until its POST is answered or it fails; a failure there is reported, unless recovery gave up on it first.
    #redeliverNow(fallbacks: Fallbacks, handOff: HandOff): void {
        fallbacks.waiting.splice(fallbacks.waiting.indexOf(handOff), 1);
        this.#forgetFallbacks(fallbacks.id);
        handOff.startedAt = this.#now();
        void this.#redeliver(handOff.redelivery, handOff)
            .catch((error: unknown) => {
                if (this.#handOffs.has(handOff)) this.#onerror(toError(error));
            })
            .finally(() => this.#endHandOff(handOff));
    }

    #endHandOff(handOff: HandOff): void {
        if (this.#handOffs.delete(handOff)) this.#notify();
    }

    // Drops the subscription's fallback state once no redelivery waits in it and no report is due.
    #forgetFallbacks(id: string): void {
        const fallbacks = this.#fallbacks.get(id);
        if (fallbacks?.waiting.length === 0 && fallbacks.report === undefined) this.#fallbacks.delete(id);
    }

    // A record gone, expired or created again since the hand-off drops the redelivery; a retryable outcome, or a sender that rejects (reported, as a refused connection), hands it off again while a delay is left, and is abandoned after the last. `handOff` is the attempt's own when this process makes it after its wait; without one it is redeliver()'s.
    async #redeliver(redelivery: WebhookRedelivery, handOff?: HandOff): Promise<void> {
        const { subscriptionId, createdAt, webhookId, body } = redelivery;
        const lifetime = this.#lifetime;
        // Neither clear() nor recovery gave up on it.
        const wanted = (): boolean => lifetime === this.#lifetime && (handOff === undefined || this.#handOffs.has(handOff));
        const record = await this.#store.get(subscriptionId);
        if (!wanted() || record === undefined || record.expiresAt <= this.#now() || record.createdAt !== createdAt) return;
        const controller = new AbortController();
        lifetime.add(controller);
        if (handOff !== undefined) handOff.controller = controller;
        const outcome = await this.#post(record.url, record.id, secretsOf(record, this.#now()), webhookId, body, controller.signal)
            .catch((error: unknown): WebhookSendOutcome => {
                if (wanted()) this.#onerror(toError(error));
                return { error: 'connection_refused' };
            })
            .finally(() => lifetime.delete(controller));
        // A send that clear() cut, or that recovery gave up on, leaves nothing behind.
        if (!wanted()) return;
        // Answered: this attempt is over, and a hand-off that follows keeps the engine busy on its own.
        if (handOff !== undefined) this.#endHandOff(handOff);
        if (!isRetryable(outcome)) {
            if ('status' in outcome && outcome.status === 413) {
                this.#onerror(
                    new Error(
                        `webhook subscription ${subscriptionId}: abandoned event ${eventIdOf(body)}, which the receiver refused as too large (413)`
                    )
                );
            }
            return;
        }
        await this.#redeliverAgain(redelivery, handOff === undefined);
    }

    // After a failed attempt, hands the redelivery off again while a delay is left (`own` for redeliver()'s attempt); after the last it is abandoned and reported.
    async #redeliverAgain(redelivery: WebhookRedelivery, own = false): Promise<void> {
        const { subscriptionId, createdAt, webhookId, body, attempts } = redelivery;
        const delayMs = this.#retryDelaysMs[attempts];
        if (delayMs === undefined) {
            this.#onerror(
                new Error(
                    `webhook subscription ${subscriptionId}: abandoned event ${eventIdOf(body)} after ${attempts + 1} failed attempts`
                )
            );
            return;
        }
        await this.#handOff({ subscriptionId, createdAt, webhookId, body, attempts: attempts + 1, delayMs }, own);
    }

    // Holds a message until resume(), out of its slot.
    #park(tracked: Tracked, message: Message): void {
        this.#release(tracked, message, 'parked');
        tracked.parked.push(message);
        this.#cap(tracked.id);
    }

    // Marks the message acknowledged, abandoned or handed off, moves the watermark past the finished messages at the front (and to an advance() made meanwhile once none is left), then frees its slot.
    #settle(tracked: Tracked, message: Message): void {
        let head = tracked.pending[0];
        while (head === message || head?.place === 'done') {
            tracked.pending.shift();
            tracked.watermark = head.position;
            head = tracked.pending[0];
        }
        if (tracked.pending.length === 0 && tracked.advanceTo !== undefined) {
            tracked.watermark = tracked.advanceTo.position;
            tracked.advanceTo = undefined;
        }
        this.#release(tracked, message, 'done');
        if (tracked.pending.length === 0) for (const listener of tracked.drained.splice(0)) listener();
    }

    // Records one outcome in the delivery status and returns whether to retry; 410 and 413 end the message, setting lastError only.
    #observe(tracked: Tracked, outcome: WebhookSendOutcome): boolean {
        const now = this.#now();
        if ('error' in outcome) {
            tracked.lastError = outcome.error;
        } else if (isSuccess(outcome.status)) {
            tracked.lastDeliveryAt = new Date(now).toISOString();
            tracked.lastError = null;
            tracked.failedSince = undefined;
            this.#count(tracked, now, false);
            return false;
        } else {
            tracked.lastError = outcome.status >= 500 ? 'http_5xx' : 'http_4xx';
            if (FINAL_STATUSES.has(outcome.status)) return false;
        }
        tracked.failedSince ??= new Date(now).toISOString();
        this.#count(tracked, now, true);
        return true;
    }

    // Adds one attempt to its minute of the window, which holds the latest minute and the 59 before it, and suspends delivery when the failures in it pass the threshold.
    #count(tracked: Tracked, now: number, failed: boolean): void {
        const minute = Math.floor(now / MINUTE_MS);
        let current = tracked.window.at(-1);
        // A clock that went back counts in the latest minute, so the minutes stay in order.
        if (current === undefined || minute > current.minute) {
            current = { minute, attempts: 0, failures: 0 };
            tracked.window.push(current);
        }
        current.attempts += 1;
        if (failed) current.failures += 1;
        while (tracked.window[0]!.minute <= current.minute - SUSPENSION_WINDOW_MINUTES) tracked.window.shift();
        if (!failed) return;
        let attempts = 0;
        let failures = 0;
        for (const counted of tracked.window) {
            attempts += counted.attempts;
            failures += counted.failures;
        }
        if (attempts >= SUSPENSION_MIN_ATTEMPTS && failures * 100 > SUSPENSION_FAILURE_PERCENT * attempts) tracked.active = false;
    }

    // Queues a control body; `ended` gets its last answer (`undefined` without one).
    #queueControl(
        record: WebhookSubscriptionRecord,
        type: WebhookControlBody['type'],
        body: () => WebhookControlBody,
        idleOnly: boolean,
        ended: (outcome: WebhookSendOutcome | undefined) => void
    ): void {
        const control: Control = { record, webhookId: generateWebhookId(type), body, idleOnly, attempts: 0, ended };
        this.#controls.add(control);
        this.#sendControl(control);
    }

    // One attempt of a control body, once it may go; it is signed with the record it was queued with, and a body over the limit, or one JSON cannot carry, is not sent.
    #sendControl(control: Control): void {
        control.dueAt = undefined;
        const { record } = control;
        const tracked = control.idleOnly ? this.#tracked.get(record.id) : undefined;
        if (tracked !== undefined && tracked.running > 0) {
            tracked.idle.push(() => {
                if (this.#controls.has(control)) this.#sendControl(control);
            });
            return;
        }
        const body = control.body();
        const text = this.#serialised(control, body);
        if (text === undefined) {
            this.#endControl(control);
            return;
        }
        if (byteLength(text) > MAX_BODY_BYTES) {
            this.#onerror(new Error(`webhook subscription ${record.id}: did not send a ${body.type} body over ${MAX_BODY_BYTES} bytes`));
            this.#endControl(control);
            return;
        }
        control.attempts += 1;
        const controller = new AbortController();
        control.controller = controller;
        control.sentAt = this.#now();
        // The answer for a body stopped meanwhile, or for a send recovery gave up on, is ignored.
        const ignored = (): boolean => !this.#controls.has(control) || control.controller !== controller;
        this.#post(record.url, record.id, secretsOf(record, this.#now()), control.webhookId, text, controller.signal).then(
            outcome => {
                if (ignored()) return;
                control.last = outcome;
                if (isRetryable(outcome)) this.#retryControl(control);
                else this.#endControl(control);
            },
            (error: unknown) => {
                if (ignored()) return;
                this.#onerror(toError(error));
                this.#retryControl(control);
            }
        );
    }

    // The body's JSON, reported once when JSON cannot carry it (a BigInt or a cycle in an error's `data`): a `terminated` body then goes, and goes again, without its `data`, and any other is not sent.
    #serialised(control: Control, body: WebhookControlBody): string | undefined {
        try {
            return JSON.stringify(body);
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            const id = control.record.id;
            if (body.type !== 'terminated') {
                this.#onerror(
                    new Error(`webhook subscription ${id}: did not send a ${body.type} body that cannot be serialised to JSON: ${reason}`)
                );
                return undefined;
            }
            this.#onerror(
                new Error(
                    `webhook subscription ${id}: sent its terminated body without error data that cannot be serialised to JSON: ${reason}`
                )
            );
            const { code, message } = body.error;
            const stripped: WebhookControlBody = { type: 'terminated', error: { code, message } };
            control.body = () => stripped;
            return JSON.stringify(stripped);
        }
    }

    // Its send is over, answered or given up on: the next attempt goes after the retry delay, or none is left.
    #retryControl(control: Control): void {
        control.sentAt = undefined;
        const delay = this.#retryDelaysMs[control.attempts - 1];
        if (delay === undefined) {
            this.#endControl(control);
            return;
        }
        control.dueAt = this.#now() + delay;
        control.retry = unref(setTimeout(() => this.#sendControl(control), delay));
    }

    #stopControl(control: Control): void {
        abortQuietly(control.controller);
        this.#endControl(control);
    }

    // Drops a control body and hands its last answer to `ended`.
    #endControl(control: Control): void {
        if (!this.#controls.delete(control)) return;
        clearTimeout(control.retry);
        control.ended(control.last);
        this.#notify();
    }

    async #post(
        url: string,
        subscriptionId: string,
        secrets: readonly string[],
        webhookId: string,
        body: string,
        signal: AbortSignal
    ): Promise<WebhookSendOutcome> {
        const headers = await signedHeaders(subscriptionId, secrets, webhookId, body, this.#now());
        return this.#sender({ url, headers, body, trusted: this.#trustedOrigins.has(new URL(url).origin), signal });
    }
}
