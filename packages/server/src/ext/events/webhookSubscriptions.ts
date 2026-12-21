import type {
    SubscribeEventsRequestParams,
    SubscribeEventsResult,
    UnsubscribeEventsRequestParams,
    UnsubscribeEventsResult
} from '@modelcontextprotocol/core/ext/events';
import type { ServerContext } from '@modelcontextprotocol/core-internal';
import { canonicalJson, EventsError, parseWebhookSecret } from '@modelcontextprotocol/core-internal/ext/events';

import { makeContext } from './context';
import type { BufferedEvent, EmitBuffer } from './emitBuffer';
import type { SubscriptionSource } from './extension';
import { checkedSelection, DEFAULT_MAX_EVENTS, selectEvent } from './poll';
import type { Batch } from './push';
import { checkedBatch, errorObject, floorOf, maxAgeSince, pagesOn, replayBuffer, startCheck, TERMINAL_KINDS } from './push';
import type { EventRegistry, RegisteredEvent } from './registry';
import type { CheckContext, WebhookRedelivery, WebhookSender, WebhookSubscriptionRecord, WebhookSubscriptionStore } from './types';
import type { SubscriptionValidator, ValidSubscription } from './validation';
import { abortQuietly, MAX_HELD_MESSAGES, RECOVER_EVERY_MS, recoveryDue, STRANDED_AFTER_MS, WebhookEngine } from './webhookEngine';

// The shortest TTL granted, whatever the client suggests.
const TTL_FLOOR_MS = 60_000;
// How long deliveries stay signed with the previous secret too after a rotation.
const ROTATION_GRACE_MS = 300_000;
// setTimeout fires at once for longer delays; a longer grant re-arms when the timer fires early, and a longer check interval runs early.
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;
// After a store call at expiry fails, the expiry timer reads the record again this much later, as the engine's sweep does.
const EXPIRY_RETRY_MS = 60_000;
// The waits between the three attempts of a fan-out pass whose store read fails; after the last the failure is reported.
const FAN_OUT_RETRY_DELAYS_MS = [100, 200];
// Emits a pending fan-out pass dropped are reported at once, then counted and reported together at most this often per event type.
const DROP_REPORT_INTERVAL_MS = 60_000;
// The longest `delivery.url` accepted, which bounds what the verification limits and the records hold per subscription.
const MAX_CALLBACK_URL_LENGTH = 2048;
// The most pages of `check` a checkNow() pass reads for one subscription where no loop reads on.
const MAX_PASS_PAGES = 100;
// The most cursors a checkNow() pass not yet started holds; a call past them gives the subscriptions it reaches a gap.
const MAX_PASS_CURSORS = 100;
// How many subscriptions a checkNow() pass runs `check` for at once.
const MAX_PASS_CHECKS = 10;
// Between an event type's name and a subscription id in the key of the queue a loop's runs have to themselves.
const OWN_QUEUE = '\u0000';

const encoder = new TextEncoder();
let unwatched: AbortSignal | undefined;

// The `signal` of callbacks for a stored subscription this process does not watch; made at first use, as Cloudflare Workers refuse it at module scope.
function unwatchedSignal(): AbortSignal {
    unwatched ??= new AbortController().signal;
    return unwatched;
}

export interface WebhookDeps {
    readonly validator: SubscriptionValidator;
    readonly registry: EventRegistry;
    readonly buffer: EmitBuffer;
    readonly sender: WebhookSender;
    readonly store: WebhookSubscriptionStore;
    // Read at every subscribe and send, so origins added later count.
    readonly trustedOrigins: ReadonlySet<string>;
    // The longest TTL granted.
    readonly webhookTtlMs: number;
    readonly checkIntervalMs: number;
    // The waits between the attempts of an event POST or control body.
    readonly retryDelaysMs: readonly number[];
    // Takes over the waits of event POSTs without a position.
    readonly retryQueue?: (redelivery: WebhookRedelivery) => Promise<void>;
    report(error: unknown): void;
}

// What this process runs for a subscription whose subscribe or refresh it handled: the expiry timer, and a check type's loop.
interface Watched {
    readonly id: string;
    // The registration it serves, so onUnsubscribe pairs with it after a removal or re-registration; an update() replaces it with the updated one.
    entry: RegisteredEvent;
    // Aborts when this process stops serving the subscription; the `signal` of its callbacks.
    readonly ended: AbortController;
    readonly ctx: CheckContext;
    // The arguments as the event type's inputSchema outputs them, for its callbacks.
    readonly args: Record<string, unknown>;
    // This process created the subscription, so it counts toward `maxSubscriptions`; one it only refreshes counts only toward its principal's share when that principal creates a webhook subscription.
    readonly created: boolean;
    // The record's expiry as last read, and when the expiry timer reads the record next; a count that finds either passed treats the watch as the timer would (Cloudflare Workers drop a request's timers once it is answered).
    expiresAt: number;
    readAt: number;
    // That read is queued.
    reading?: boolean;
    expiry?: ReturnType<typeof setTimeout>;
    // A check type's loop: the position checked up to, the next check, and when it is due (infinite while it waits for acknowledgements).
    position: string | null;
    checkTimer?: ReturnType<typeof setTimeout>;
    checkAt: number;
    // When the run of the loop that is queued or in flight began.
    checking?: number;
    // The loop reads on from a cursor (of a subscribe, a refresh or a checkNow() page) as tasks settled() waits for, until a page leaves nothing waiting.
    replaying?: boolean;
    // A checkNow() pass found the loop not running, and read from its own cursors; the next run of the loop clears it.
    stopped?: boolean;
    // The request that started the watch here carried a cursor and `maxAgeMs`: its receipt time less `maxAgeMs`, before which no run of a check type's loop delivers an event.
    floor?: number;
    // The pages being read continue a run of truncated ones the subscriber was already told of, by the subscribe answer or a gap envelope.
    skipping?: boolean;
    // A check type's loop this process took over from no cursor: its first `check` call that returns starts from now (its events dropped) for a type with replay.
    fromNow?: boolean;
    // The cursor of the first refresh this process answered, when that answer was a gap, until the next refresh: one that carries it again retries after a lost answer.
    gapCursor?: string | null;
}

// What a page of `check` reads from and moves: a watch's loop, or a checkNow() pass where no loop runs.
type CheckState = Pick<Watched, 'entry' | 'ctx' | 'args' | 'position' | 'floor' | 'skipping' | 'fromNow'>;

// A subscribe request in flight for one id, from the id's derivation until it answers.
interface Subscribing {
    readonly id: string;
    readonly name: string;
    readonly principal: string;
    // Aborts when the client cancels the request.
    readonly signal: AbortSignal;
    // Recovery gives up on it (`abandoned`) STRANDED_AFTER_MS after this, whether it was cut off (Cloudflare Workers never resume such a request) or is only that slow.
    readonly startedAt: number;
    abandoned?: boolean;
    // A termination that reached it meanwhile: parked for the request to apply before or after its write, or, once `ending` is set, applied without it; `ending` resolves to whether such an end in this process removed the record.
    terminated?: EventsError;
    ending?: Promise<boolean>;
}

// A termination recovery applies for a subscribe request it gave up on, when its latest attempt began, and whether it was begun once more.
interface RecoveryEnd {
    readonly id: string;
    readonly name: string;
    readonly error: EventsError;
    startedAt: number;
    rerun?: boolean;
}

type Queues = Map<string, Promise<unknown>>;

// One emit for a fan-out pass: the event and the positions after and before it, `null` for a type without replay.
interface Emitted {
    readonly buffered: BufferedEvent;
    readonly cursor: string | null;
    readonly previous: string | null;
}

// One piece of an event type's work, run one at a time in order: a fan-out pass, or the replay of an emit-only subscribe.
interface Task {
    // What recovery's report calls it.
    readonly what: string;
    // When it started, or last made progress; recovery gives up on it after STRANDED_AFTER_MS without progress (`stranded`, so its late steps deliver nothing) and starts the next task.
    progressAt?: number;
    stranded: boolean;
    // Never rejects.
    run(): Promise<void>;
    // Marks as lost what it held, once recovery gives up on it.
    lost(): void;
    // A pass: the subscriptions this process ended while it ran, which it hands nothing more.
    readonly ended?: Set<string>;
}

// An event type's tasks: the one running, and those waiting, oldest first.
interface TypeQueue {
    running?: Task;
    readonly waiting: Task[];
}

// The emits of one event type that one store listing delivers, in emit order; `dropped` when its cap dropped some, or the pass before it failed for good, so every subscription it lists gets a gap. It makes progress when it lists a record or hands the engine a delivery.
interface Pass extends Task {
    readonly entry: RegisteredEvent;
    readonly emits: Emitted[];
    // A checkNow() pass, which holds no emits: the cursors of its calls, in call order, which it reads `check` from where no loop runs.
    readonly cursors: Array<string | null>;
    readonly ended: Set<string>;
    dropped: boolean;
}

// One event type's dropped emits since the last report and the latest of them, when that report went out, and the timer of the next.
interface Drops {
    count: number;
    latest?: string;
    reportedAt?: number;
    timer?: ReturnType<typeof setTimeout>;
}

// Takes the termination that reached a subscribe in flight, so it is applied once.
function takeTermination(subscribing: Subscribing): EventsError | undefined {
    const { terminated } = subscribing;
    subscribing.terminated = undefined;
    return terminated;
}

// Timers never keep the process alive on their own.
function unref(timer: ReturnType<typeof setTimeout>): ReturnType<typeof setTimeout> {
    (timer as { unref?: () => void }).unref?.();
    return timer;
}

// Runs `task` once the tasks queued before it under `key` have settled.
function enqueue<T>(queues: Queues, key: string, task: () => Promise<T>): Promise<T> {
    const run = (queues.get(key) ?? Promise.resolve()).then(task);
    const ran = run.then(
        () => {},
        () => {}
    );
    queues.set(key, ran);
    void ran.then(() => {
        if (queues.get(key) === ran) queues.delete(key);
    });
    return run;
}

function isExpired(record: WebhookSubscriptionRecord): boolean {
    return record.expiresAt <= Date.now();
}

// No suggestion or `null` gets the cap; a suggestion is clamped up to the floor and down to the cap.
function grantMs(ttlMs: number | null | undefined, maxMs: number): number {
    return ttlMs === undefined || ttlMs === null ? maxMs : Math.min(maxMs, Math.max(TTL_FLOOR_MS, ttlMs));
}

// `sub_` and 22 base64url characters of the SHA-256 of the canonical key, with the arguments as the client sent them, so every replica and schema version derives the same id.
async function subscriptionIdOf(principal: string, url: string, name: string, rawArgs: Record<string, unknown>): Promise<string> {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', encoder.encode(canonicalJson([principal, url, name, rawArgs])));
    let binary = '';
    for (const byte of new Uint8Array(digest)) binary += String.fromCodePoint(byte);
    return `sub_${btoa(binary).replaceAll('+', '-').replaceAll('/', '_').slice(0, 22)}`;
}

function notFound(): EventsError {
    return new EventsError('notFound', 'Subscription not found', { kind: 'subscription' });
}

// `events/subscribe` and `events/unsubscribe`: webhook subscriptions in the store, their expiry and check loops, the emit fan-out and termination (SEP-3415 §Webhook-Based Delivery).
export class WebhookSubscriptions implements SubscriptionSource {
    readonly #deps: WebhookDeps;
    readonly #engine: WebhookEngine;
    readonly #watched = new Map<string, Watched>();
    // Subscribe, unsubscribe and expiry of one subscription run one at a time in this process; termination does not queue, so a hook that terminates never waits on itself.
    readonly #byId: Queues = new Map();
    // Subscribes in flight: a termination that reaches one is applied by it, never stored over. Replicas can still race: the store has no compare-and-set.
    readonly #subscribing = new Set<Subscribing>();
    // Terminations whose store calls are in flight; a refresh that arrives meanwhile applies them itself, as their request may have ended.
    readonly #ending = new Set<{ readonly id: string; readonly name: string; readonly error: EventsError }>();
    // Creates past the quota check that have no watch yet.
    readonly #starting = new Set<Subscribing>();
    // By event type: its passes and create-time replays, one at a time, so each subscription's deliveries reach the engine in position order; and by event type and subscription, the runs of a loop that settled() waits for. A task that ends, or recovery, starts the next one by a direct call: Cloudflare Workers drop a promise's continuations once the request that made it has ended.
    readonly #types = new Map<string, TypeQueue>();
    // By event type: the pass not yet started, which the type's next emits join.
    readonly #pending = new Map<string, Pass>();
    readonly #drops = new Map<string, Drops>();
    // Event types whose last pass failed for good, so the next pass to run gives every subscription it reaches a gap.
    readonly #failedPasses = new Set<string>();
    // Terminations recovery applies, until an attempt's delete is answered; one whose attempt has not got that far past the stranded limit is begun once more, as Cloudflare Workers drop a finished request's continuations, then given up on.
    readonly #recoveryEnds = new Set<RecoveryEnd>();
    // The settled() calls waiting, each on a promise made in its caller's request, which every change wakes.
    readonly #waiters = new Set<() => void>();
    // When stranded passes were last looked for.
    #recoveredAt: number | undefined;
    // How long a task goes without progress before recovery gives up on it; the test hook shortens it.
    #strandedAfterMs = STRANDED_AFTER_MS;

    constructor(deps: WebhookDeps) {
        this.#deps = deps;
        this.#engine = new WebhookEngine({
            sender: deps.sender,
            store: deps.store,
            trustedOrigins: deps.trustedOrigins,
            onerror: error => deps.report(error),
            watches: id => this.#watched.has(id),
            retryDelaysMs: deps.retryDelaysMs,
            retryQueue: deps.retryQueue,
            onchange: () => this.#wake()
        });
    }

    // What `maxSubscriptions` counts here: the subscriptions this process created and watches within their grant, and the creates still starting.
    get size(): number {
        return this.#count(() => true);
    }

    // Those of them `principal` holds.
    countOf(principal: string | null): number {
        return this.#count(held => held === principal);
    }

    // Subscriptions this process watches (an expiry timer each), after handling their subscribe or refresh.
    get watching(): number {
        return this.#watched.size;
    }

    // Subscriptions this process holds delivery state for.
    get delivering(): number {
        return this.#engine.size;
    }

    async subscribe(params: SubscribeEventsRequestParams, ctx: ServerContext): Promise<SubscribeEventsResult> {
        this.#recover();
        const floor = floorOf(params.cursor, params.maxAgeMs);
        const { url, secret } = params.delivery;
        const valid = await this.#deps.validator.validate('webhook', params, ctx, () => {
            this.#assertCallback(url);
            if (parseWebhookSecret(secret) === undefined) {
                throw new EventsError('invalidParams', 'delivery.secret must be whsec_ followed by base64 of 24 to 64 bytes');
            }
        });
        // validate('webhook', …) refuses a request without a principal.
        const id = await subscriptionIdOf(valid.principal!, url, valid.entry.name, params.arguments ?? {});
        const ttl = grantMs(params.ttlMs, this.#deps.webhookTtlMs);
        const subscribing: Subscribing = {
            id,
            name: valid.entry.name,
            principal: valid.principal!,
            signal: ctx.mcpReq.signal,
            startedAt: Date.now()
        };
        this.#subscribing.add(subscribing);
        try {
            return await enqueue(this.#byId, id, async () => {
                const endings = [...this.#ending].filter(ending => ending.id === id && ending.name === subscribing.name);
                const existing = await this.#unexpired(id);
                if (existing === undefined) for (const ending of endings) this.#ending.delete(ending);
                else subscribing.terminated ??= endings[0]?.error;
                return existing === undefined
                    ? this.#create(id, valid, params, ttl, subscribing, floor)
                    : this.#refresh(existing, valid, params, ttl, subscribing, floor);
            });
        } finally {
            this.#subscribing.delete(subscribing);
            // A termination this request did not apply, because it failed or answered first, is applied now, unless it was applied without it.
            const left = takeTermination(subscribing);
            if (left !== undefined && subscribing.ending === undefined) {
                await this.#end(id, subscribing.name, left).catch((error: unknown) => this.#deps.report(error));
            }
        }
    }

    async unsubscribe(params: UnsubscribeEventsRequestParams, ctx: ServerContext): Promise<UnsubscribeEventsResult> {
        this.#recover();
        const { entry, principal } = await this.#deps.validator.validate('webhook', params, ctx);
        const id = await subscriptionIdOf(principal!, params.delivery.url, entry.name, params.arguments ?? {});
        return enqueue(this.#byId, id, async () => {
            const record = await this.#unexpired(id);
            if (record === undefined || !(await this.#deps.store.delete(id))) throw notFound();
            const watched = this.#watched.get(id);
            this.#release(id);
            await this.#unsubscribed(record, watched);
            return {};
        });
    }

    // Hands an emitted event to the engine for each matching stored subscription, after the earlier emits of its type; it never waits on a receiver or the store.
    fanOut(name: string, buffered: BufferedEvent, { cursor, previous }: { cursor: string | null; previous: string | null }): void {
        this.#recover();
        const entry = this.#deps.registry.get(name);
        // A type that offers no webhook delivery has no webhook subscriptions to list.
        if (entry === undefined || entry.definition.delivery?.webhook === false) return;
        const pass = this.#passFor(name, entry);
        pass.emits.push({ buffered, cursor, previous });
        if (pass.emits.length <= MAX_HELD_MESSAGES) return;
        const oldest = pass.emits.shift()!;
        pass.dropped = true;
        this.#reportDrop(name, oldest.buffered.occurrence.eventId);
    }

    // Queues a pass that runs `check` for each stored subscription of a check type, from `cursor` where this process runs no loop for it, after the type's earlier passes; it never waits on `check`, a receiver or the store.
    checkNow(name: string, cursor: string | null): void {
        this.#recover();
        const entry = this.#deps.registry.get(name);
        if (entry === undefined || entry.definition.delivery?.webhook === false) return;
        const pass = this.#passFor(name, entry);
        if (pass.cursors.includes(cursor)) return;
        if (pass.cursors.length < MAX_PASS_CURSORS) {
            pass.cursors.push(cursor);
            return;
        }
        if (!pass.dropped) {
            this.#deps.report(
                new Error(
                    `webhook fan-out of '${name}': dropped a checkNow() call, past the ${MAX_PASS_CURSORS} cursors waiting for one pass`
                )
            );
        }
        pass.dropped = true;
    }

    // The type's pass not yet started, when it is of this registration, else a new one behind it: an emit or checkNow() of an updated or re-registered type starts a pass of its own.
    #passFor(name: string, entry: RegisteredEvent): Pass {
        const pending = this.#pending.get(name);
        if (pending?.entry === entry) return pending;
        const started: Pass = {
            what: 'a pass',
            entry,
            emits: [],
            cursors: [],
            ended: new Set(),
            dropped: false,
            stranded: false,
            run: () => {
                if (this.#pending.get(name) === started) this.#pending.delete(name);
                if (this.#failedPasses.delete(name)) started.dropped = true;
                return this.#deliverPass(started).catch((error: unknown) => this.#deps.report(error));
            },
            // As a pass that failed for good: the next pass gives every subscription it reaches a gap.
            lost: () => this.#failedPasses.add(name)
        };
        this.#pending.set(name, started);
        this.#queueTask(name, started);
        return started;
    }

    // Moves the watches of `previous` to its updated registration, so their next check parses with its schemas.
    update(previous: RegisteredEvent, next: RegisteredEvent): void {
        for (const watched of this.#watched.values()) if (watched.entry === previous) watched.entry = next;
    }

    // Sends a `terminated` envelope to each matching subscription in the store, deletes it and runs onUnsubscribe.
    async terminate(name: string, error: EventsError, subscriptionId?: string): Promise<void> {
        this.#recover();
        const ids = new Set<string>();
        if (subscriptionId === undefined) {
            for await (const record of this.#deps.store.listByName(name)) ids.add(record.id);
            // Subscribes still in flight end too, as push ends the streams still starting.
            for (const subscribing of this.#subscribing) if (subscribing.name === name) ids.add(subscribing.id);
        } else {
            ids.add(subscriptionId);
        }
        await Promise.all([...ids].map(id => this.#end(id, name, error)));
    }

    // Resolves once every fan-out pass, create-time replay and run of a loop that reads on from a cursor queued so far has run, or was given up on as stranded, every termination recovery applies has had its delete answered or was given up on, and the engine is not busy, waiting for work queued meanwhile too, or once `signal` aborts; subscription tasks are not waited on, so a hook may await it.
    async settled(signal?: AbortSignal): Promise<void> {
        this.#recover();
        while (signal?.aborted !== true && (this.#types.size > 0 || this.#recoveryEnds.size > 0 || this.#engine.busy)) {
            await this.#change(signal);
            this.#recover();
        }
    }

    // The next attempt of an event POST that webhookRetryQueue was given.
    redeliver(redelivery: WebhookRedelivery): Promise<void> {
        this.#recover();
        return this.#engine.redeliver(redelivery);
    }

    // Resolves at the next change, at the abort of `signal`, or after RECOVER_EVERY_MS, when recovery runs. The caller holds this timer of its own, not unref'd: Cloudflare Workers cancel a request left waiting with none, and Node.js would exit before the retries it waits on.
    async #change(signal: AbortSignal | undefined): Promise<void> {
        let wake!: () => void;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            await new Promise<void>(resolve => {
                wake = resolve;
                this.#waiters.add(wake);
                timer = setTimeout(wake, RECOVER_EVERY_MS);
                signal?.addEventListener('abort', wake, { once: true });
            });
        } finally {
            clearTimeout(timer);
            this.#waiters.delete(wake);
            signal?.removeEventListener('abort', wake);
        }
    }

    // Wakes every settled() call waiting, by a direct call to each.
    #wake(): void {
        for (const wake of this.#waiters) wake();
    }

    // Adds a task to the event type's queue, which starts it after the caller's step once nothing of the type runs.
    #queueTask(name: string, task: Task): void {
        const queue = this.#types.get(name);
        if (queue !== undefined) {
            queue.waiting.push(task);
            return;
        }
        this.#types.set(name, { waiting: [task] });
        queueMicrotask(() => this.#next(name));
    }

    // Starts the type's oldest waiting task unless one runs, or drops the queue once none waits.
    #next(name: string): void {
        const queue = this.#types.get(name);
        if (queue === undefined || queue.running !== undefined) return;
        const task = queue.waiting.shift();
        if (task === undefined) {
            this.#types.delete(name);
            this.#wake();
            return;
        }
        queue.running = task;
        task.progressAt = Date.now();
        void task.run().then(() => this.#finish(name, task));
    }

    // Ends `task`, which finished or which recovery gave up on, and starts the next unless that was done already.
    #finish(name: string, task: Task): void {
        const queue = this.#types.get(name);
        if (queue?.running !== task) return;
        queue.running = undefined;
        this.#next(name);
    }

    // Sets how long work goes unanswered or without progress before recovery gives up on it, for tests.
    strandAfter(ms: number): void {
        this.#strandedAfterMs = ms;
        this.#engine.strandAfter(ms);
    }

    // Drops what this process holds, without onUnsubscribe, as a process restart would; the store keeps its records.
    clear(): void {
        for (const watched of this.#watched.values()) this.#stop(watched);
        this.#watched.clear();
        this.#subscribing.clear();
        this.#starting.clear();
        this.#recoveryEnds.clear();
        this.#pending.clear();
        this.#failedPasses.clear();
        for (const drops of this.#drops.values()) clearTimeout(drops.timer);
        this.#drops.clear();
        this.#engine.clear();
    }

    // An absolute `https` URL, or one whose exact origin is trusted, of at most MAX_CALLBACK_URL_LENGTH characters.
    #assertCallback(url: string): void {
        if (url.length > MAX_CALLBACK_URL_LENGTH) {
            throw new EventsError('invalidParams', `delivery.url must be at most ${MAX_CALLBACK_URL_LENGTH} characters`);
        }
        let parsed: URL | undefined;
        try {
            parsed = new URL(url);
        } catch {
            parsed = undefined;
        }
        if (parsed !== undefined && (parsed.protocol === 'https:' || this.#deps.trustedOrigins.has(parsed.origin))) return;
        throw new EventsError('invalidParams', 'delivery.url must be an absolute https URL, or one whose origin is in trustedOrigins');
    }

    // Quota, verification and onSubscribe, then the start position, tracked before the record is stored; a termination meanwhile fails it. A check type's loop keeps to `floor`.
    async #create(
        id: string,
        valid: ValidSubscription,
        params: SubscribeEventsRequestParams,
        ttl: number,
        subscribing: Subscribing,
        floor: number | undefined
    ): Promise<SubscribeEventsResult> {
        const { entry, args } = valid;
        const principal = valid.principal!;
        const { url, secret } = params.delivery;
        // A watch left over here belongs to a subscription that ended elsewhere: its record is gone.
        this.#release(id);
        this.#deps.validator.assertCapacity(principal, this.#adopted(principal));
        // Counted from the quota check on, so concurrent creates cannot all pass it; the watch takes the count over in one step.
        this.#starting.add(subscribing);
        try {
            await this.#engine.verify(principal, url, secret, id, subscribing.signal);
            const watched = this.#watch(id, entry, principal, args, true);
            try {
                await entry.definition.onSubscribe?.(watched.ctx, args);
            } catch (error) {
                watched.ended.abort();
                this.#engine.forget(id);
                throw error;
            }
            const from = params.cursor ?? null;
            const now = Date.now();
            const record: WebhookSubscriptionRecord = {
                id,
                principal,
                name: entry.name,
                // As the client sent them, so a store that serialises records keeps them; callbacks get them parsed.
                arguments: params.arguments ?? {},
                url,
                secret,
                expiresAt: now + ttl,
                createdAt: now
            };
            let start: Batch;
            // `endedHere`: an end in this process removed the record; `gone`: the record was gone, so whichever end removed it ran onUnsubscribe.
            let endedHere = false;
            let gone = false;
            try {
                start =
                    entry.kind === 'check'
                        ? await this.#startCheck(record, watched, from, maxAgeSince(floor), subscribing)
                        : await this.#startEmitOnly(record, watched, from, params.maxAgeMs, subscribing);
                const terminated = takeTermination(subscribing);
                if (terminated !== undefined) {
                    endedHere = (await subscribing.ending) === true;
                    gone = !(await this.#deps.store.delete(id));
                    throw terminated;
                }
            } catch (error) {
                watched.ended.abort();
                // That end owns this process's delivery state for the id, its `terminated` body included.
                if (!endedHere) this.#engine.forget(id);
                if (!gone) await this.#unsubscribed(record, watched);
                throw error;
            }
            this.#watched.set(id, watched);
            this.#arm(watched, record.expiresAt);
            this.#send(record, start, start.cursor);
            if (entry.kind === 'check') {
                watched.position = start.position;
                watched.floor = floor;
                const more = pagesOn(start, from);
                watched.skipping = start.truncated && more;
                watched.replaying = more;
                this.#schedule(watched, more);
            }
            return { id, refreshBefore: new Date(record.expiresAt).toISOString(), cursor: start.cursor, truncated: start.truncated };
        } finally {
            this.#starting.delete(subscribing);
        }
    }

    async #startCheck(
        record: WebhookSubscriptionRecord,
        watched: Watched,
        from: string | null,
        maxAgeMs: number | undefined,
        subscribing: Subscribing
    ): Promise<Batch> {
        const ctx = makeContext({ ...watched.ctx, maxEvents: DEFAULT_MAX_EVENTS });
        const start = await startCheck(watched.entry, ctx, watched.args, from, maxAgeMs, this.#deps.report);
        const terminated = takeTermination(subscribing);
        if (terminated !== undefined) throw terminated;
        this.#engine.track(record.id, start.cursor);
        await this.#deps.store.put(record);
        return start;
    }

    // Reads the replay as it queues behind the fan-out, so an emit is either replayed or finds the stored record; the replay reaches the engine before the next fan-out.
    #startEmitOnly(
        record: WebhookSubscriptionRecord,
        watched: Watched,
        from: string | null,
        maxAgeMs: number | undefined,
        subscribing: Subscribing
    ): Promise<Batch> {
        const { buffer, report } = this.#deps;
        const replay = replayBuffer(buffer, watched.entry, watched.ctx, watched.args, from, maxAgeMs, report);
        // Emits after the replay read start a pass behind this task, which they find the record from.
        this.#pending.delete(record.name);
        return new Promise<Batch>((resolve, reject) => {
            const task: Task = {
                what: `the replay of subscription ${record.id}`,
                stranded: false,
                run: () => this.#replay(record, watched, replay, subscribing, task).then(resolve, reject),
                // It tracked the subscription before its store write, so a gap tells of the replay should the record be stored.
                lost: () => this.#engine.markGap(record, replay.cursor)
            };
            this.#queueTask(record.name, task);
        });
    }

    // Tracks and stores the subscription, then hands the engine its replay; one recovery gave up on meanwhile hands it nothing, as the type's later passes may have delivered.
    async #replay(
        record: WebhookSubscriptionRecord,
        watched: Watched,
        replay: Batch,
        subscribing: Subscribing,
        task: Task
    ): Promise<Batch> {
        const { report } = this.#deps;
        const terminated = takeTermination(subscribing);
        if (terminated !== undefined) throw terminated;
        this.#engine.track(record.id, replay.cursor);
        await this.#deps.store.put(record);
        const checked = await Promise.all(replay.events.map(event => checkedSelection(watched.entry, event, report)));
        if (task.stranded) return { ...replay, events: [] };
        for (const event of checked) if (event !== undefined) this.#engine.deliver(record, event, event.cursor ?? null, replay.cursor);
        // The buffered events after the last one delivered were skipped for this subscription, so the watermark moves past them once delivery settles.
        this.#engine.advance(record.id, replay.position);
        return { ...replay, events: [] };
    }

    // A new grant and a rotated secret; the client's cursor seeds the watermark only where this process tracks none (a type without replay seeds `null`), and a check type's loop started here keeps to `floor`. The first refresh this process answers for an emit-only subscription with replay it did not create reports a gap when its buffer cannot serve the client's cursor, and so does the next refresh when it retries with that cursor.
    async #refresh(
        record: WebhookSubscriptionRecord,
        valid: ValidSubscription,
        params: SubscribeEventsRequestParams,
        ttl: number,
        subscribing: Subscribing,
        floor: number | undefined
    ): Promise<SubscribeEventsResult> {
        const { id } = record;
        const now = Date.now();
        const { secret } = params.delivery;
        const rotated =
            secret === record.secret ? {} : { secret, previousSecret: { secret: record.secret, expiresAt: now + ROTATION_GRACE_MS } };
        const refreshed: WebhookSubscriptionRecord = { ...record, ...rotated, expiresAt: now + ttl };
        await this.#endIfTerminated(subscribing, record, false);
        await this.#deps.store.put(refreshed);
        await this.#endIfTerminated(subscribing, refreshed, true);
        // Read before resume(), so a suspension shows as `active: false` on the refresh that ends it.
        const deliveryStatus = this.#engine.status(id);
        const from = params.cursor ?? null;
        const { entry } = valid;
        // After a restart, or on another replica, the client's cursor is where delivery stood (SEP-3415): one this buffer cannot serve lost what was not delivered, so delivery goes on from the buffer head, or from where this process already delivers.
        const watched = this.#watched.get(id);
        // A delivery that began here first already reported the restart, unless its gap mark is still untold.
        const first =
            watched === undefined &&
            entry.kind === 'emitOnly' &&
            entry.replay &&
            !this.#deps.buffer.serves(entry.name, from) &&
            !this.#engine.restartTold(id);
        const lost = first || (watched?.gapCursor !== undefined && from === watched.gapCursor);
        // A type without replay has no position, whatever cursor the client sent.
        const start = lost ? this.#deps.buffer.head(entry.name) : from;
        if (this.#engine.watermark(id) === undefined) this.#engine.track(id, entry.replay ? start : null);
        this.#engine.resume(id);
        // Only the refresh right after the first gap answer can be its retry.
        this.#keep(refreshed, valid, from, floor).gapCursor = first ? from : undefined;
        // The gap answer tells the subscriber of what this process marked lost so far, its restart mark included, so no gap envelope repeats it.
        if (lost) this.#engine.gapAnswered(id);
        // Events this process lost since the subscriber was last told.
        const gap = this.#engine.answerGap(id, from);
        return {
            id,
            refreshBefore: new Date(refreshed.expiresAt).toISOString(),
            cursor: this.#engine.watermark(id) ?? null,
            truncated: lost || gap,
            ...(deliveryStatus === undefined ? {} : { deliveryStatus })
        };
    }

    // Re-arms a refreshed subscription's timer and returns its watch, or starts watching it here (no `maxSubscriptions` place) when this process had not: a check type's loop then starts from `from` at once, as tasks settled() waits for, or from now an interval later for a type with replay without one, kept to `floor`. A loop this process has that does not run starts again likewise from a refresh's cursor, the replay point (SEP-3415).
    #keep(record: WebhookSubscriptionRecord, { entry, args }: ValidSubscription, from: string | null, floor: number | undefined): Watched {
        let watched = this.#watched.get(record.id);
        const starts = watched === undefined || (entry.kind === 'check' && from !== null && !this.#loops(watched));
        if (watched === undefined) {
            watched = this.#watch(record.id, entry, record.principal, args, false);
            this.#watched.set(record.id, watched);
        }
        if (starts) {
            watched.position = from;
            watched.floor = floor;
        }
        if (starts && entry.kind === 'check') {
            watched.fromNow = from === null;
            watched.skipping = false;
            watched.replaying = from !== null;
            if (from === null) this.#schedule(watched);
            else {
                // Nothing at or before the client's cursor is left to deliver.
                this.#engine.advance(record.id, from);
                this.#queueCheck(watched);
            }
        }
        this.#arm(watched, record.expiresAt);
        return watched;
    }

    #watch(id: string, entry: RegisteredEvent, principal: string, args: Record<string, unknown>, created: boolean): Watched {
        const ended = new AbortController();
        const ctx = makeContext({ name: entry.name, subscriptionId: id, principal, mode: 'webhook', signal: ended.signal });
        const unarmed = Number.POSITIVE_INFINITY;
        return {
            id,
            entry,
            ended,
            ctx,
            args,
            created,
            expiresAt: unarmed,
            readAt: unarmed,
            position: null,
            checkAt: Number.NEGATIVE_INFINITY
        };
    }

    // The watches this process created within their grant whose principal `matches`, and the creates still starting; a watch whose read at expiry is due gets it queued.
    #count(matches: (principal: string | null) => boolean): number {
        const now = Date.now();
        let count = 0;
        for (const watched of this.#watched.values()) {
            if (watched.readAt <= now) this.#readAtExpiry(watched);
            if (watched.created && watched.expiresAt > now && matches(watched.ctx.principal)) count += 1;
        }
        for (const subscribing of this.#starting) if (matches(subscribing.principal)) count += 1;
        return count;
    }

    // The watches `principal` holds here within their grant that this process did not create, which its share counts when it creates another; after a restart the share holds once its subscriptions are refreshed here, and until then it may create more.
    #adopted(principal: string): number {
        const now = Date.now();
        let count = 0;
        for (const watched of this.#watched.values()) {
            if (!watched.created && watched.expiresAt > now && watched.ctx.principal === principal) count += 1;
        }
        return count;
    }

    #arm(watched: Watched, expiresAt: number): void {
        watched.expiresAt = expiresAt;
        this.#armIn(watched, Math.min(Math.max(expiresAt - Date.now(), 0), MAX_TIMER_DELAY_MS));
    }

    #armIn(watched: Watched, delay: number): void {
        clearTimeout(watched.expiry);
        watched.readAt = Date.now() + delay;
        watched.expiry = unref(setTimeout(() => this.#readAtExpiry(watched), delay));
    }

    // The expiry timer's read, queued once; a failed store call is reported and read again EXPIRY_RETRY_MS later while this watch is current, so every watch ends once the store answers.
    #readAtExpiry(watched: Watched): void {
        if (watched.reading === true) return;
        watched.reading = true;
        void enqueue(this.#byId, watched.id, () => this.#recheck(watched.id))
            .catch((error: unknown) => {
                this.#deps.report(error);
                if (this.#watched.get(watched.id) === watched) this.#armIn(watched, EXPIRY_RETRY_MS);
            })
            .finally(() => (watched.reading = false));
    }

    // Queues a task for one subscription off the caller's path; a failure goes to onerror.
    #later(id: string, task: () => Promise<void>): void {
        enqueue(this.#byId, id, task).catch((error: unknown) => this.#deps.report(error));
    }

    // The stored record, after expiring it if its grant passed.
    async #unexpired(id: string): Promise<WebhookSubscriptionRecord | undefined> {
        const record = await this.#deps.store.get(id);
        if (record === undefined || !isExpired(record)) return record;
        await this.#expire(record);
        return undefined;
    }

    // Reads the record again: gone ends what this process runs for it, a later expiry re-arms the timer, a passed one expires it.
    async #recheck(id: string): Promise<void> {
        const record = await this.#deps.store.get(id);
        if (record === undefined) {
            this.#release(id);
            return;
        }
        if (isExpired(record)) {
            await this.#expire(record);
            return;
        }
        const watched = this.#watched.get(id);
        if (watched !== undefined) this.#arm(watched, record.expiresAt);
    }

    // onUnsubscribe runs only after a delete that removed the record, so once per subscription; resolves to whether it did, and `answered` hears at once that the delete was answered.
    async #expire(record: WebhookSubscriptionRecord, answered?: () => void): Promise<boolean> {
        const deleted = await this.#deps.store.delete(record.id);
        answered?.();
        const watched = this.#watched.get(record.id);
        this.#release(record.id);
        if (deleted) await this.#unsubscribed(record, watched);
        return deleted;
    }

    // Ends one subscription of event type `name` with `error`: delete, a `terminated` envelope, onUnsubscribe.
    async #end(id: string, name: string, error: EventsError, answered?: () => void): Promise<void> {
        const inFlight = [...this.#subscribing].filter(subscribing => subscribing.id === id && subscribing.name === name);
        // A subscribe in flight applies the termination itself, so it never stores what this ended; once recovery gave up on one, or one was told of an earlier end, this applies it and tells them all, as those behind cannot run first.
        if (inFlight.length > 0 && inFlight.every(subscribing => subscribing.abandoned !== true && subscribing.ending === undefined)) {
            for (const subscribing of inFlight) subscribing.terminated ??= error;
            return;
        }
        const marker = { id, name, error };
        this.#ending.add(marker);
        const ending = this.#endNow(id, name, error, answered).finally(() => this.#ending.delete(marker));
        const removed = ending.catch(() => false);
        for (const subscribing of inFlight) {
            subscribing.terminated ??= error;
            const before = subscribing.ending;
            subscribing.ending = Promise.all([before, removed]).then(([earlier, now]) => earlier === true || now);
        }
        await ending;
    }

    // Resolves to whether it removed the record; `answered` hears at once that its delete was answered.
    async #endNow(id: string, name: string, error: EventsError, answered?: () => void): Promise<boolean> {
        const record = await this.#deps.store.get(id);
        if (record?.name !== name) return false;
        return isExpired(record) ? this.#expire(record, answered) : this.#endStored(record, error, answered);
    }

    // A termination that reached this refresh ends `record`, and the refresh answers with its error; after one applied without it, a refresh whose own write (`written`) brought the record back only deletes it once that end removed the record.
    async #endIfTerminated(subscribing: Subscribing, record: WebhookSubscriptionRecord, written: boolean): Promise<void> {
        const terminated = takeTermination(subscribing);
        if (terminated === undefined) return;
        await (written && (await subscribing.ending) === true ? this.#deps.store.delete(record.id) : this.#endStored(record, terminated));
        throw terminated;
    }

    // Only the process whose delete removed the record sends the envelope and runs onUnsubscribe; resolves to whether it did, and `answered` hears at once that the delete was answered.
    async #endStored(record: WebhookSubscriptionRecord, error: EventsError, answered?: () => void): Promise<boolean> {
        const deleted = await this.#deps.store.delete(record.id);
        for (const ending of this.#ending) if (ending.id === record.id && ending.error === error) this.#ending.delete(ending);
        answered?.();
        if (!deleted) return false;
        const watched = this.#watched.get(record.id);
        // Forget first: forget() stops the control bodies queued before it.
        this.#release(record.id);
        void this.#engine.sendControl(record, { type: 'terminated', error: errorObject(error) });
        await this.#unsubscribed(record, watched);
        return true;
    }

    // Stops what this process runs for the subscription and drops its delivery state; a pass that runs hands it nothing more.
    #release(id: string): void {
        for (const { running } of this.#types.values()) running?.ended?.add(id);
        const watched = this.#watched.get(id);
        if (watched !== undefined) {
            this.#watched.delete(id);
            this.#stop(watched);
        }
        this.#engine.forget(id);
    }

    // Its `ended` was made in the request that started the watch, which may not be this one.
    #stop(watched: Watched): void {
        abortQuietly(watched.ended);
        clearTimeout(watched.expiry);
        clearTimeout(watched.checkTimer);
    }

    async #unsubscribed(record: WebhookSubscriptionRecord, watched: Watched | undefined): Promise<void> {
        const entry = watched?.entry ?? this.#deps.registry.get(record.name);
        if (entry?.definition.onUnsubscribe === undefined) return;
        const args = watched?.args ?? (await this.#argumentsOf(entry, record));
        if (args === undefined) return;
        const ctx = watched?.ctx ?? this.#contextOf(record, AbortSignal.abort());
        try {
            await entry.definition.onUnsubscribe(ctx, args);
        } catch (error) {
            this.#deps.report(error);
        }
    }

    // A stored record's arguments as the event type's inputSchema outputs them, or `undefined` (reported) when they no longer parse.
    async #argumentsOf(entry: RegisteredEvent, record: WebhookSubscriptionRecord): Promise<Record<string, unknown> | undefined> {
        try {
            return await entry.parseArguments(record.arguments);
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            this.#deps.report(
                new Error(`webhook subscription ${record.id}: skipped, its stored arguments do not parse: ${reason}`, { cause: error })
            );
            return undefined;
        }
    }

    #contextOf(record: WebhookSubscriptionRecord, signal: AbortSignal): CheckContext {
        return makeContext({ name: record.name, subscriptionId: record.id, principal: record.principal, mode: 'webhook', signal });
    }

    // Starts the type's next task past one that made no progress for more than STRANDED_AFTER_MS, as Cloudflare Workers drop a finished request's I/O and timers unsettled; what that task held is marked lost. A subscribe request unanswered that long, cut off or only slow, stops counting toward `maxSubscriptions`, and terminations stop waiting for it and the requests behind it. At most once a second.
    #recover(): void {
        const now = Date.now();
        if (!recoveryDue(this.#recoveredAt, now)) return;
        this.#recoveredAt = now;
        for (const end of this.#recoveryEnds) {
            if (now - end.startedAt <= this.#strandedAfterMs) continue;
            if (end.rerun !== true) {
                end.rerun = true;
                this.#applyRecoveryEnd(end);
                continue;
            }
            this.#recoveryEnds.delete(end);
            this.#deps.report(
                new Error(
                    `webhook subscription ${end.id}: gave up on a termination that recovery applied, after two attempts made no progress for ${this.#strandedAfterMs} ms`
                )
            );
        }
        for (const subscribing of this.#subscribing) {
            if (now - subscribing.startedAt <= this.#strandedAfterMs) continue;
            this.#starting.delete(subscribing);
            if (subscribing.abandoned === true) continue;
            subscribing.abandoned = true;
            this.#deps.report(
                new Error(
                    `webhook subscription ${subscribing.id}: gave up on an events/subscribe request unanswered for ${this.#strandedAfterMs} ms`
                )
            );
            const parked = subscribing.ending === undefined ? takeTermination(subscribing) : undefined;
            if (parked !== undefined) this.#applyRecoveryEnd({ id: subscribing.id, name: subscribing.name, error: parked, startedAt: now });
        }
        for (const [key, queue] of this.#types) {
            const task = queue.running;
            if (task === undefined || now - task.progressAt! <= this.#strandedAfterMs) continue;
            task.stranded = true;
            task.lost();
            const [name] = key.split(OWN_QUEUE);
            this.#deps.report(
                new Error(`webhook fan-out of '${name}': gave up on ${task.what} that made no progress for ${this.#strandedAfterMs} ms`)
            );
            this.#finish(key, task);
        }
    }

    // One attempt of `end`, counted until its delete is answered, so an onUnsubscribe that awaits settled() does not wait for itself; a failure is reported. Another attempt is safe: only a delete that removes the record sends `terminated` and runs onUnsubscribe.
    #applyRecoveryEnd(end: RecoveryEnd): void {
        this.#recoveryEnds.add(end);
        end.startedAt = Date.now();
        const answered = (): void => {
            this.#recoveryEnds.delete(end);
            this.#wake();
        };
        this.#end(end.id, end.name, end.error, answered)
            .catch((error: unknown) => this.#deps.report(error))
            .finally(answered);
    }

    // One store listing delivers the pass, a checkNow() pass to up to MAX_PASS_CHECKS subscriptions at once; a failed store read lists again after a wait, skipping the subscriptions already reached; the last failure throws, and the type's next pass gives every subscription it reaches a gap, as the cap does. A pass recovery gave up on stops at its next step.
    async #deliverPass(pass: Pass): Promise<void> {
        const reached = new Set<string>();
        const checks = new Set<Promise<void>>();
        try {
            for (let attempt = 0; !pass.stranded; attempt++) {
                try {
                    for await (const record of this.#deps.store.listByName(pass.entry.name)) {
                        if (pass.stranded) return;
                        pass.progressAt = Date.now();
                        if (reached.has(record.id)) continue;
                        reached.add(record.id);
                        if (isExpired(record)) {
                            this.#later(record.id, () => this.#recheck(record.id));
                            continue;
                        }
                        if (pass.entry.kind !== 'check') {
                            await this.#deliverTo(record, pass);
                            continue;
                        }
                        const check = this.#checkFor(record, pass)
                            .catch((error: unknown) => this.#deps.report(error))
                            .finally(() => checks.delete(check));
                        checks.add(check);
                        if (checks.size >= MAX_PASS_CHECKS) await Promise.race(checks);
                    }
                    return;
                } catch (error) {
                    if (pass.stranded) return;
                    const delay = FAN_OUT_RETRY_DELAYS_MS[attempt];
                    if (delay === undefined) {
                        this.#failedPasses.add(pass.entry.name);
                        throw error;
                    }
                    await new Promise(resolve => unref(setTimeout(resolve, delay)));
                }
            }
        } finally {
            await Promise.all(checks);
        }
    }

    // The pass's events to one subscription, in emit order, after a gap for the emits its cap, or a failed pass before it, dropped.
    async #deliverTo(record: WebhookSubscriptionRecord, pass: Pass): Promise<void> {
        const { entry, emits, dropped } = pass;
        const { report } = this.#deps;
        if (dropped) this.#engine.markGap(record, emits[0]!.previous);
        const watched = this.#watched.get(record.id);
        const args = watched?.args ?? (await this.#argumentsOf(entry, record));
        if (args === undefined || pass.stranded) return;
        const ctx = watched?.ctx ?? this.#contextOf(record, unwatchedSignal());
        for (const { buffered, cursor, previous } of emits) {
            const selected = selectEvent(entry, ctx, args, buffered, report);
            const occurrence = selected === undefined ? undefined : await checkedSelection(entry, selected, report);
            if (pass.stranded) return;
            // A skipped event moves the watermark past it once nothing before it is pending, so the refresh cursor follows the buffer; it starts no state for an id this process does not track.
            if (occurrence === undefined) this.#engine.advance(record.id, cursor);
            else this.#engine.deliver(record, occurrence, cursor, previous);
            pass.progressAt = Date.now();
        }
    }

    // Reports an emit a pending pass dropped at once, unless a report for the type went out in the last DROP_REPORT_INTERVAL_MS; then it counts towards the next.
    #reportDrop(name: string, eventId: string): void {
        const drops = this.#drops.get(name) ?? { count: 0 };
        this.#drops.set(name, drops);
        const now = Date.now();
        if (drops.timer === undefined && (drops.reportedAt === undefined || now - drops.reportedAt >= DROP_REPORT_INTERVAL_MS)) {
            drops.reportedAt = now;
            this.#deps.report(
                new Error(
                    `webhook fan-out of '${name}': dropped event ${eventId}, past the ${MAX_HELD_MESSAGES} emits waiting for one store listing`
                )
            );
            return;
        }
        drops.count += 1;
        drops.latest = eventId;
        drops.timer ??= unref(setTimeout(() => this.#reportDrops(name, drops), drops.reportedAt! + DROP_REPORT_INTERVAL_MS - now));
    }

    // Reports how many emits of the type were dropped since the last report, and the latest.
    #reportDrops(name: string, drops: Drops): void {
        const { count, latest } = drops;
        drops.timer = undefined;
        drops.reportedAt = Date.now();
        drops.count = 0;
        drops.latest = undefined;
        this.#deps.report(
            new Error(
                `webhook fan-out of '${name}': dropped ${count} more ${count === 1 ? 'event' : 'events'} since the last report, the latest ${latest}`
            )
        );
    }

    #send(record: WebhookSubscriptionRecord, batch: Batch, seed: string | null): void {
        for (const event of batch.events) this.#engine.deliver(record, event, event.cursor ?? null, seed);
    }

    // The next run of a check type's loop: after a page with more waiting that moved on, at once once the engine has delivered everything of the subscription; otherwise an interval later. A wait for acknowledgements that a checkNow() page began meanwhile stands.
    #schedule(watched: Watched, more = false): void {
        if (watched.checkAt === Number.POSITIVE_INFINITY) return;
        clearTimeout(watched.checkTimer);
        if (!more) {
            watched.replaying = false;
            const delay = Math.min(this.#deps.checkIntervalMs, MAX_TIMER_DELAY_MS);
            watched.checkAt = Date.now() + delay;
            watched.checkTimer = unref(setTimeout(() => void this.#check(watched), delay));
            return;
        }
        watched.checkAt = Number.POSITIVE_INFINITY;
        this.#engine.whenIdle(watched.id, () => {
            if (this.#watched.get(watched.id) !== watched) return;
            watched.checkAt = Date.now();
            if (watched.replaying === true) this.#queueCheck(watched);
            else watched.checkTimer = unref(setTimeout(() => void this.#check(watched), 0));
        });
    }

    // Queues a run of the loop as a task of its own, by a direct call, so settled() waits for it and the type's passes do not.
    #queueCheck(watched: Watched): void {
        watched.checking = Date.now();
        const run = (): Promise<void> => this.#check(watched).catch((error: unknown) => this.#deps.report(error));
        const task: Task = { what: `a check for subscription ${watched.id}`, stranded: false, run, lost: () => {} };
        this.#queueTask(`${watched.entry.name}${OWN_QUEUE}${watched.id}`, task);
    }

    // Whether this process's loop for the subscription runs: a run is queued or in flight and not given up on, it waits for acknowledgements, or its timer is not past due by an interval (Cloudflare Workers drop a request's timers once it is answered).
    #loops(watched: Watched): boolean {
        const now = Date.now();
        if (watched.checking !== undefined && now - watched.checking <= this.#strandedAfterMs) return true;
        return now <= watched.checkAt + this.#deps.checkIntervalMs;
    }

    // One run of a check type's loop: a page since the last run.
    async #check(watched: Watched): Promise<void> {
        const { id, entry } = watched;
        let more = false;
        watched.checking = Date.now();
        watched.stopped = false;
        try {
            const record = await this.#deps.store.get(id);
            if (this.#watched.get(id) !== watched) return;
            if (record === undefined || isExpired(record)) {
                // The expiry path decides; it stops this loop unless the record was refreshed meanwhile.
                this.#later(id, () => this.#recheck(id));
            } else {
                more = await this.#page(record, watched, () => this.#watched.get(id) === watched);
            }
        } catch (error) {
            if (this.#watched.get(id) !== watched) return;
            if (error instanceof EventsError && TERMINAL_KINDS.has(error.kind)) {
                this.#end(id, entry.name, error).catch((error_: unknown) => {
                    this.#deps.report(error_);
                    // The end failed on the store: the loop runs again, and its terminal error retries the end.
                    if (this.#watched.get(id) === watched) this.#schedule(watched);
                });
                return;
            }
            this.#deps.report(error);
        } finally {
            watched.checking = undefined;
        }
        if (this.#watched.get(id) !== watched) return;
        this.#schedule(watched, more);
    }

    // One page of at most DEFAULT_MAX_EVENTS events since `state.position`, handed to the engine (but for the events in `handed`, which it adds to) with a `gap` envelope for a truncated result, unless `current()` fails or another page moved the position meanwhile; resolves to whether more wait.
    async #page(record: WebhookSubscriptionRecord, state: CheckState, current: () => boolean, handed?: Set<string>): Promise<boolean> {
        const { entry } = state;
        const from = state.position;
        const maxAgeMs = maxAgeSince(state.floor);
        const ctx = makeContext({ ...state.ctx, maxEvents: DEFAULT_MAX_EVENTS, maxAgeMs });
        const result = await entry.definition.check!(ctx, state.args, from);
        // Taken over from no cursor, a type with replay starts from the cursor of the first call, as a subscription from now does.
        const start = state.fromNow === true && result.cursor !== null;
        state.fromNow = false;
        const batch = start
            ? { cursor: result.cursor, truncated: false, events: [], position: result.cursor }
            : await checkedBatch(entry, from, result, maxAgeMs, this.#deps.report);
        if (!current() || state.position !== from) return false;
        const events = handed === undefined ? batch.events : batch.events.filter(event => !handed.has(event.eventId));
        for (const event of events) handed?.add(event.eventId);
        // A process that begins to deliver from a pass's cursor cannot tell what another left undelivered before it: a gap says so once.
        if (handed !== undefined && events.length > 0 && this.#engine.watermark(record.id) === undefined)
            this.#engine.markGap(record, from);
        this.#send(record, { ...batch, events }, from);
        // A quiet batch moves the watermark to the upstream cursor once nothing awaits an answer, so the refresh cursor advances.
        if (events.length === 0) this.#engine.advance(record.id, batch.position);
        // One gap per run of truncated pages, marked and sent at once at the watermark of each attempt as for abandoned events (the batch cursor without one); a page continuing a run already told of sends none.
        if (batch.truncated && state.skipping !== true) this.#engine.sendGap(record, batch.cursor);
        state.position = batch.position;
        const more = pagesOn(batch, from);
        state.skipping = batch.truncated && more;
        return more;
    }

    // A checkNow() pass for one subscription. Where this process's loop for it runs, and is past its start from now, the pass reads one page from the loop's position and the loop reads on at once, as tasks settled() waits for, so each event goes once. Elsewhere it reads from each of its cursors to the end, as readFrom() does.
    async #checkFor(record: WebhookSubscriptionRecord, pass: Pass): Promise<void> {
        const watched = this.#watched.get(record.id);
        const loop = watched !== undefined && watched.fromNow !== true ? watched : undefined;
        // What this pass did not read, no later run here reads again.
        let gapAt: { readonly position: string | null } | undefined;
        try {
            if (loop !== undefined && this.#loops(loop)) {
                // A loop that waits for acknowledgements reaches the new events itself.
                const waits = loop.checkAt === Number.POSITIVE_INFINITY;
                const more = waits || (await this.#page(record, loop, () => !pass.stranded && this.#watched.get(record.id) === loop));
                if (more) {
                    loop.replaying = true;
                    this.#schedule(loop, true);
                }
            } else {
                gapAt = { position: pass.cursors[0]! };
                await this.#readFrom(record, pass, loop, position => (gapAt = { position }));
            }
        } catch (error) {
            if (error instanceof EventsError && TERMINAL_KINDS.has(error.kind)) {
                // Waits for the delete's answer only, so an onUnsubscribe that awaits settled() does not wait for this pass.
                await new Promise<void>(resolve => {
                    this.#end(record.id, pass.entry.name, error, resolve)
                        .catch((error_: unknown) => this.#deps.report(error_))
                        .finally(resolve);
                });
            } else {
                this.#deps.report(error);
                // Sent at once, as the process may end before another delivery.
                if (gapAt !== undefined && !pass.stranded && !pass.ended.has(record.id)) this.#engine.sendGap(record, gapAt.position);
            }
        }
        pass.progressAt = Date.now();
    }

    // Pages of `check` for a subscription whose loop does not run here, from each cursor of the pass to the end, an event once; `at` hears each position reached. A `gap` goes at once for what the pass before it failed to read, for what a loop that stopped here left unread (unless the pass begins at its position), and where the pass stops with more waiting: after MAX_PASS_PAGES pages, or once the engine has no room for another.
    async #readFrom(
        record: WebhookSubscriptionRecord,
        pass: Pass,
        loop: Watched | undefined,
        at: (position: string | null) => void
    ): Promise<void> {
        const { entry, cursors } = pass;
        const { id } = record;
        const args = loop?.args ?? (await this.#argumentsOf(entry, record));
        const current = (): boolean => !pass.stranded && !pass.ended.has(id);
        if (args === undefined || !current()) return;
        const ctx = loop?.ctx ?? this.#contextOf(record, unwatchedSignal());
        const jumps = loop !== undefined && loop.stopped !== true && !(cursors.length === 1 && cursors[0] === loop.position);
        if (loop !== undefined) loop.stopped = true;
        if (pass.dropped || jumps) this.#engine.sendGap(record, cursors[0]!);
        const handed = new Set<string>();
        let latest = record;
        let pages = 0;
        for (const since of cursors) {
            const state: CheckState = { entry, ctx, args, position: since, fromNow: since === null };
            at(since);
            while (await this.#page(latest, state, current, handed)) {
                at(state.position);
                pass.progressAt = Date.now();
                pages += 1;
                if (pages >= MAX_PASS_PAGES || this.#engine.held(id) + DEFAULT_MAX_EVENTS > MAX_HELD_MESSAGES) {
                    this.#engine.sendGap(latest, state.position);
                    return;
                }
                // As the loop reads the record before each page: an end on another process stops the pass, and a refresh or a rotated secret reaches its POSTs.
                const read = await this.#deps.store.get(id);
                if (read === undefined || isExpired(read) || read.createdAt !== record.createdAt || !current()) return;
                latest = read;
            }
            // The read ends at the upstream's head, whatever the last event handed carried.
            if (current()) this.#engine.advance(id, state.position);
        }
    }
}
