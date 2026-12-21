import type {
    EventOccurrence,
    SubscribeEventsRequestParams,
    SubscribeEventsResult,
    UnsubscribeEventsRequestParams,
    UnsubscribeEventsResult
} from '@modelcontextprotocol/core/ext/events';
import type { ServerContext } from '@modelcontextprotocol/core-internal';
import type { EventsErrorKind } from '@modelcontextprotocol/core-internal/ext/events';
import { EventsError } from '@modelcontextprotocol/core-internal/ext/events';

import { makeContext } from './context';
import type { SubscriptionSource } from './extension';
import { LocalJobs } from './localJobs';
import type { Attempt, Outbox } from './outbox';
import { addControl, admit, claim, CLAIM_MS, emptyOutbox, hasRoom, nextDue, settle, watermark } from './outbox';
import { checkedSelection, DEFAULT_MAX_EVENTS } from './poll';
import type { Batch } from './push';
import { checkedBatch, errorObject, floorOf, maxAgeSince, pagesOn, startCheck, TERMINAL_KINDS } from './push';
import type { RegisteredEvent } from './registry';
import { parse, sha256, sleep, update } from './storage';
import type { StoredLog } from './storedLog';
import { verifyStored, WAIT_MS, WAITS } from './storedVerification';
import type {
    CheckContext,
    EventsJob,
    EventsOptions,
    EventsRecord,
    EventsStorage,
    WebhookSendOutcome,
    WebhookSubscriptionRecord
} from './types';
import type { ValidSubscription } from './validation';
import { notOffered } from './validation';
import { QUEUE_FULL_RETRY_MS, secretsOf, signedHeaders, STRANDED_AFTER_MS, untilAborted, verificationLimit } from './webhookEngine';
import type { WebhookDeps } from './webhookSubscriptions';
import { assertDelivery, grantMs, isExpired, notFound, ROTATION_GRACE_MS, subscriptionIdOf } from './webhookSubscriptions';

const PREFIX = 'webhook/';
// The subscriptions one call works on at once, and the most once slow ones are counted too.
const CONCURRENCY = 16;
const MAX_CONCURRENCY = 64;
// Work slower than this stops holding up the subscriptions, or the POSTs, behind it.
const SLOW_MS = 2000;
// This long after its first read of a subscription, a run leaves the rest to its next job.
const RUN_BUDGET_MS = 15_000;
// How many records a subscribe over the quota reads, to drop the expired ones.
const REAP_SAMPLE = 32;

interface Subscription extends WebhookSubscriptionRecord {
    // Differs for each create of one id, so late work for an earlier one changes nothing.
    readonly generation: string;
    // `starting` holds the id and a quota place until verification and onSubscribe are done; `ended` only sends `terminated`.
    phase: 'starting' | 'live' | 'ended';
    error?: { kind: EventsErrorKind; message: string; data?: Record<string, unknown> };
    // No event from before this time is delivered (`maxAgeMs`).
    readonly floor?: number;
    outbox: Outbox;
    // The time of the job already scheduled.
    wakeAt?: number;
    // The hashed cursor of the last subscribe, when it was told of a gap; the next one carries it again if that answer was lost.
    gapCursor?: string;
    // Until onUnsubscribe has run, or this time, the id cannot be subscribed again.
    stoppingUntil?: number;
}

interface Sending {
    readonly attempt: Attempt;
    readonly answered: Promise<unknown>;
    outcome?: WebhookSendOutcome;
}

export interface StoredWebhookDeps extends Omit<WebhookDeps, 'buffer' | 'store' | 'retryQueue'> {
    readonly storage: EventsStorage;
    readonly log: StoredLog;
    readonly schedule: EventsOptions['schedule'];
}

function prefixOf(name: string): string {
    return `${PREFIX}${encodeURIComponent(name)}/`;
}

// The principal is in the key so that quotas are counted from keys alone.
async function keyOf(name: string, principal: string, id: string): Promise<string> {
    return `${prefixOf(name)}${await sha256(principal)}/${id}`;
}

function ownerOf(key: string): string {
    return key.split('/')[2]!;
}

// From a random start, so a call the host cuts short does not always miss the same keys.
function rotated(keys: string[]): string[] {
    const start = Math.floor(Math.random() * keys.length);
    return [...keys.slice(start), ...keys.slice(0, start)];
}

// One key of each principal in turn, so one principal's slow subscriptions do not all go first.
function interleaved(keys: string[]): string[] {
    const taken = new Map<string, number>();
    const rounds: string[][] = [];
    for (const key of keys) {
        const round = taken.get(ownerOf(key)) ?? 0;
        taken.set(ownerOf(key), round + 1);
        (rounds[round] ??= []).push(key);
    }
    return rounds.flat();
}

async function untilSlow(work: Promise<unknown>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([work, new Promise(resolve => (timer = setTimeout(resolve, SLOW_MS)))]);
    clearTimeout(timer);
}

function stopping(sub: Subscription): Subscription {
    const stoppingUntil = Date.now() + CLAIM_MS;
    return { ...sub, phase: 'ended', outbox: emptyOutbox(), stoppingUntil, expiresAt: Math.max(sub.expiresAt, stoppingUntil) };
}

function isStopped(sub: Subscription): boolean {
    return sub.phase === 'ended' && (sub.stoppingUntil ?? 0) <= Date.now();
}

// Runs every key, then throws what failed.
async function each(keys: string[], task: (key: string) => Promise<unknown>): Promise<void> {
    const errors: unknown[] = [];
    const running = new Set<Promise<unknown>>();
    const queue = interleaved(rotated(keys)).values();
    const work = async (): Promise<void> => {
        for (const key of queue) {
            while (running.size >= MAX_CONCURRENCY) await Promise.race(running);
            const run: Promise<unknown> = task(key)
                .catch((error: unknown) => errors.push(error))
                .finally(() => running.delete(run));
            running.add(run);
            await untilSlow(run);
        }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, work));
    await Promise.all(running);
    if (errors.length > 1)
        throw new AggregateError(errors, `${errors.length} webhook subscriptions failed, the first with ${String(errors[0])}`);
    if (errors.length > 0) throw errors[0];
}

// A page without a cursor cannot be read again after a failed or conflicting write.
function noCursor({ name }: RegisteredEvent): TypeError {
    return new TypeError(`event '${name}': with storage, return a cursor from check or set delivery: { webhook: false }`);
}

function contextOf({ name, id, principal, floor }: Subscription, signal = new AbortController().signal): CheckContext {
    return makeContext({
        name,
        subscriptionId: id,
        principal,
        mode: 'webhook',
        signal,
        maxEvents: DEFAULT_MAX_EVENTS,
        maxAgeMs: maxAgeSince(floor)
    });
}

// Webhook delivery with `storage`: each subscription is one record changed by compare-and-set, and a job only says when to look at it.
export class StoredWebhooks implements SubscriptionSource {
    readonly #deps: StoredWebhookDeps;
    readonly #local: LocalJobs;

    constructor(deps: StoredWebhookDeps) {
        this.#deps = deps;
        this.#local = new LocalJobs(job =>
            this.deliver(job).catch((error: unknown) => {
                deps.report(error);
                this.#local.add(job, Date.now() + deps.checkIntervalMs, false);
            })
        );
    }

    async subscribe(params: SubscribeEventsRequestParams, ctx: ServerContext): Promise<SubscribeEventsResult> {
        const { storage, validator, trustedOrigins, webhookTtlMs, report } = this.#deps;
        const floor = floorOf(params.cursor, params.maxAgeMs);
        const { url, secret } = params.delivery;
        const valid = await validator.validate('webhook', params, ctx, () => assertDelivery(url, secret, trustedOrigins));
        const { name } = valid.entry;
        const principal = valid.principal!;
        const id = await subscriptionIdOf(principal, url, name, params.arguments ?? {});
        const key = await keyOf(name, principal, id);
        const ttl = grantMs(params.ttlMs, webhookTtlMs);
        const from = params.cursor ?? null;
        for (let waits = 0; waits < WAITS; waits++) {
            ctx.mcpReq.signal.throwIfAborted();
            const existing = parse<Subscription>(await this.#load(key));
            let result: SubscribeEventsResult | undefined;
            if (existing?.phase === 'live') {
                result = await this.#refresh(key, existing, secret, await sha256(JSON.stringify(from)), ttl);
            } else if (existing === undefined || isStopped(existing)) {
                await this.#assertCapacity(key, true);
                const now = Date.now();
                const starting: Subscription = {
                    id,
                    principal,
                    name,
                    arguments: params.arguments ?? {},
                    url,
                    secret,
                    createdAt: now,
                    expiresAt: now + CLAIM_MS,
                    generation: globalThis.crypto.randomUUID(),
                    phase: 'starting',
                    floor,
                    outbox: emptyOutbox()
                };
                const reserved = await update<Subscription, boolean>(storage, key, current =>
                    current === undefined || isStopped(current) ? [starting, true] : [current, false]
                );
                if (reserved) result = await this.#create(key, starting, valid, from, ttl, ctx.mcpReq.signal);
            }
            if (result === undefined) {
                await sleep(Math.random() * 2 * WAIT_MS);
                continue;
            }
            await this.wake({ name, key }).catch(report);
            return result;
        }
        throw verificationLimit(QUEUE_FULL_RETRY_MS);
    }

    async unsubscribe(params: UnsubscribeEventsRequestParams, ctx: ServerContext): Promise<UnsubscribeEventsResult> {
        const { entry, principal } = await this.#deps.validator.validate('webhook', params, ctx);
        const id = await subscriptionIdOf(principal!, params.delivery.url, entry.name, params.arguments ?? {});
        const removed = await this.#remove(await keyOf(entry.name, principal!, id), ({ phase }) => phase !== 'ended');
        if (removed === undefined || isExpired(removed)) throw notFound();
        return {};
    }

    // `entry` is the registration that `remove()` or a schema change has just taken out of the registry.
    async terminate(name: string, error: EventsError, subscriptionId?: string, entry?: RegisteredEvent): Promise<void> {
        const keys = await this.#deps.storage.keys(prefixOf(name));
        await each(
            keys.filter(key => subscriptionId === undefined || key.endsWith(`/${subscriptionId}`)),
            async key => {
                if (await this.#end(key, error, entry)) await this.wake({ name, key }).catch(this.#deps.report);
            }
        );
    }

    async wake(job: EventsJob): Promise<void> {
        const { schedule } = this.#deps;
        if (schedule === undefined) this.#local.add(job, Date.now(), true);
        else await schedule({ ...job, at: Date.now() }, 0);
    }

    async deliver(job?: EventsJob): Promise<void> {
        const prefix = job === undefined ? PREFIX : prefixOf(job.name);
        const { storage, schedule } = this.#deps;
        const keys = job?.key === undefined ? [...(job?.keys ?? (await storage.keys(prefix)))] : [job.key];
        if (!keys.every(key => key.startsWith(prefix))) throw new TypeError('pass deliver() a job as schedule was given it');
        // `at` shows the job came back through `schedule`, so a queue is there to spread the work over invocations.
        if (schedule !== undefined && job?.at !== undefined && keys.length > CONCURRENCY) {
            while (keys.length > 0) await this.wake({ name: job.name, keys: keys.splice(0, CONCURRENCY) });
            return;
        }
        await each(keys, key => this.#run(key, job?.key === undefined ? undefined : job.at));
    }

    settled(signal?: AbortSignal): Promise<void> {
        return this.#local.settled(signal);
    }

    clear(): void {
        this.#local.clear();
    }

    // Resolves `undefined` when concurrent creates took the last quota places, for the caller to try again.
    async #create(
        key: string,
        starting: Subscription,
        { entry, args }: ValidSubscription,
        from: string | null,
        ttl: number,
        request: AbortSignal
    ): Promise<SubscribeEventsResult | undefined> {
        const { storage, report } = this.#deps;
        // The request's signal also aborts once it is answered, which must not stop what onSubscribe started.
        const controller = new AbortController();
        const { signal } = controller;
        const abort = (): void => controller.abort();
        request.addEventListener('abort', abort);
        const ctx = contextOf(starting, signal);
        let counted = false;
        let subscribed = false;
        try {
            // Counted again now that `key` is reserved, so concurrent creates cannot all pass.
            await this.#assertCapacity(key, false);
            counted = true;
            await verifyStored(storage, starting, ttl, (webhookId, body) => this.#post(starting, webhookId, body));
            // Taken before onSubscribe, so what the upstream it starts emits at once is delivered.
            const head = from === null && entry.kind === 'emitOnly' ? await this.#read(entry, ctx, args, null) : undefined;
            await entry.definition.onSubscribe?.(ctx, args);
            subscribed = true;
            const start =
                head ??
                (await (entry.kind === 'check'
                    ? startCheck(entry, ctx, args, from, ctx.maxAgeMs, report)
                    : this.#read(entry, contextOf(starting, signal), args, from)));
            if (start.position === null) {
                report(noCursor(entry));
                throw notOffered(`Event type ${entry.name} does not offer webhook delivery`, 'webhook');
            }
            const gapCursor = start.truncated ? await sha256(JSON.stringify(from)) : undefined;
            const expiresAt = Date.now() + ttl;
            const started = await this.#change(key, starting, (current, abandoned) => {
                current.phase = 'live';
                current.expiresAt = expiresAt;
                // The answer tells of this page's truncation.
                current.outbox.skipping = true;
                current.gapCursor = gapCursor;
                admit(current.outbox, entry.kind, start, pagesOn(start, from), abandoned);
                return true;
            });
            if (started)
                return {
                    id: starting.id,
                    refreshBefore: new Date(expiresAt).toISOString(),
                    cursor: start.cursor,
                    truncated: start.truncated
                };
            const error = parse<Subscription>(await storage.get(key))?.error;
            throw error === undefined ? notFound() : new EventsError(error.kind, error.message, error.data);
        } catch (error) {
            abort();
            // A later create of this id now owns whatever onSubscribe set up for it.
            const replaced = await update<Subscription, boolean>(storage, key, current =>
                current?.generation === starting.generation
                    ? [subscribed ? stopping(current) : undefined, false]
                    : [current, current?.phase === 'live']
            ).catch(report);
            if (subscribed && replaced !== true) await this.#unsubscribed(key, starting, entry);
            if (!counted && error instanceof EventsError) return undefined;
            throw error;
        } finally {
            request.removeEventListener('abort', abort);
        }
    }

    async #assertCapacity(key: string, reap: boolean): Promise<void> {
        const { storage, validator } = this.#deps;
        const keys = await storage.keys(PREFIX);
        const others = keys.filter(other => other !== key);
        const own = others.filter(other => ownerOf(other) === ownerOf(key));
        // Reservations past a principal's share are about to be refused, so they take no place from others.
        const held = new Map<string, number>();
        for (const other of others) held.set(ownerOf(other), Math.min(validator.share, (held.get(ownerOf(other)) ?? 0) + 1));
        let total = 0;
        for (const count of held.values()) total += count;
        try {
            validator.assertCounts(total, own.length);
        } catch (error) {
            if (!reap) throw error;
            await each(
                [own, others].flatMap(group => rotated(group).slice(0, REAP_SAMPLE / 2)),
                other => this.#load(other).catch(this.#deps.report)
            );
            await this.#assertCapacity(key, false);
        }
    }

    // The subscription is live, so the client's cursor moves nothing (SEP-3415).
    #refresh(
        key: string,
        existing: Subscription,
        secret: string,
        cursorHash: string,
        ttl: number
    ): Promise<SubscribeEventsResult | undefined> {
        return this.#change(key, existing, current => {
            const now = Date.now();
            const { outbox } = current;
            if (secret !== current.secret) current.previousSecret = { secret: current.secret, expiresAt: now + ROTATION_GRACE_MS };
            current.secret = secret;
            current.expiresAt = now + ttl;
            const untold = outbox.told < outbox.lost;
            const truncated = untold || current.gapCursor === cursorHash;
            current.gapCursor = untold ? cursorHash : undefined;
            outbox.told = outbox.lost;
            return {
                id: current.id,
                refreshBefore: new Date(current.expiresAt).toISOString(),
                cursor: watermark(outbox),
                truncated,
                deliveryStatus: outbox.status
            };
        });
    }

    // Reads, claims, POSTs and settles until nothing of the subscription is due, then schedules its next job.
    async #run(key: string, jobAt?: number): Promise<void> {
        const { registry, retryDelaysMs } = this.#deps;
        const sending = new Set<Sending>();
        let deadline: number | undefined;
        let unread = true;
        let readable = true;
        let sent = false;
        let firstPages: number | undefined;
        let failure: { error: unknown } | undefined;
        for (;;) {
            const seen = await this.#load(key);
            const sub = parse<Subscription>(seen);
            if (sub === undefined || sub.phase === 'starting') {
                this.#local.idle(key);
                return;
            }
            // Another deployment may serve a type this one has not registered.
            const entry = registry.get(sub.name);
            const reads = readable && sub.phase === 'live' && entry !== undefined && entry.definition.delivery?.webhook !== false;
            const from = sub.outbox.position;
            const room = hasRoom(sub.outbox);
            firstPages ??= sub.outbox.pages;
            let page: Batch | undefined;
            // Without room `check` still runs, as it may revoke the subscription.
            if (reads && (room ? unread || sub.outbox.more : unread && entry.kind === 'check')) {
                try {
                    page = await this.#readNext(entry, sub);
                } catch (error) {
                    if (error instanceof EventsError && TERMINAL_KINDS.has(error.kind)) await this.#end(key, error, entry, sub.generation);
                    else failure = { error };
                }
                readable = page !== undefined;
                if (!readable) continue;
                if (!room) page = undefined;
            }
            deadline ??= Date.now() + RUN_BUDGET_MS;
            const inTime = Date.now() < deadline;
            const step = await this.#change(
                key,
                sub,
                (current, abandoned) => {
                    const { outbox } = current;
                    // Another run added a page meanwhile.
                    const stale = page !== undefined && outbox.pages !== sub.outbox.pages;
                    if (page !== undefined && !stale) admit(outbox, entry!.kind, page, pagesOn(page, from), abandoned);
                    else if (reads && unread && !stale) outbox.more = true;
                    return { current, stale, attempts: inTime || !sent ? claim(outbox, retryDelaysMs, abandoned) : [] };
                },
                seen
            );
            if (step === undefined) continue;
            const { current, stale, attempts } = step;
            // The second page added since this run began was also read since, so it has what this run came for.
            unread = stale && current.outbox.pages < firstPages + 2;
            if (attempts.length === 0) {
                const more = reads && (unread || (current.outbox.more === true && hasRoom(current.outbox)));
                if (more && inTime) continue;
                await this.#scheduleNext(key, current, more ? 0 : nextDue(current.outbox), jobAt);
                if (sending.size === 0) break;
                // The job just scheduled reads on; this run only waits for its POSTs.
                unread = false;
                jobAt = undefined;
            }
            sent = true;
            await this.#send(key, current, attempts, sending);
        }
        if (failure !== undefined) throw failure.error;
    }

    // The page after the stored position, or `undefined` (reported) when the stored arguments no longer parse.
    async #readNext(entry: RegisteredEvent, sub: Subscription): Promise<Batch | undefined> {
        let args: Record<string, unknown>;
        try {
            args = await entry.parseArguments(sub.arguments);
        } catch (error) {
            this.#deps.report(new Error(`webhook subscription ${sub.id}: skipped, its stored arguments do not parse`, { cause: error }));
            return undefined;
        }
        const controller = new AbortController();
        const { signal } = controller;
        const timer = setTimeout(
            () => controller.abort(new Error(`webhook subscription ${sub.id}: gave up on reading events after ${STRANDED_AFTER_MS} ms`)),
            STRANDED_AFTER_MS
        );
        try {
            const page = await untilAborted(this.#read(entry, contextOf(sub, signal), args, sub.outbox.position, true), signal);
            if (page.position === null) throw noCursor(entry);
            return page;
        } finally {
            clearTimeout(timer);
        }
    }

    async #read(
        entry: RegisteredEvent,
        ctx: CheckContext,
        args: Record<string, unknown>,
        from: string | null,
        stored = false
    ): Promise<Batch> {
        const { log, report } = this.#deps;
        if (entry.kind === 'check') return checkedBatch(entry, from, await entry.definition.check!(ctx, args, from), ctx.maxAgeMs, report);
        const page = await log.read(entry, ctx, args, from, stored);
        const events = await Promise.all(page.events.map(event => checkedSelection(entry, event, report)));
        return { ...page, events: events.filter((event): event is EventOccurrence => event !== undefined) };
    }

    // Starts `attempts`, then settles the answered POSTs in one write; slow ones stay in `sending`.
    async #send(key: string, sub: Subscription, attempts: Attempt[], sending: Set<Sending>): Promise<void> {
        const started = attempts.map(attempt => {
            const post: Sending = {
                attempt,
                answered: this.#post(sub, attempt.webhookId, attempt.body).then(outcome => (post.outcome = outcome))
            };
            sending.add(post);
            return post.answered;
        });
        await untilSlow(Promise.all(started));
        await Promise.race([...sending].map(post => post.answered));
        const answered = [...sending].filter(post => post.outcome !== undefined);
        for (const post of answered) sending.delete(post);
        await this.#change(key, sub, ({ outbox }, abandoned) => {
            for (const { attempt, outcome } of answered) settle(outbox, attempt, outcome!, this.#deps.retryDelaysMs, abandoned);
        });
    }

    async #post(sub: Subscription, webhookId: string, body: string): Promise<WebhookSendOutcome> {
        const { sender, trustedOrigins, report } = this.#deps;
        const { url } = sub;
        const controller = new AbortController();
        const { signal } = controller;
        const timer = setTimeout(() => controller.abort(), STRANDED_AFTER_MS);
        try {
            const headers = await signedHeaders(sub.id, secretsOf(sub, Date.now()), webhookId, body, Date.now());
            return await untilAborted(sender({ url, headers, body, trusted: trustedOrigins.has(new URL(url).origin), signal }), signal);
        } catch (error) {
            if (signal.aborted) return { error: 'timeout' };
            report(error);
            return { error: 'connection_refused' };
        } finally {
            clearTimeout(timer);
        }
    }

    async #scheduleNext(key: string, sub: Subscription, dueAt: number, jobAt: number | undefined): Promise<void> {
        const { schedule, registry, checkIntervalMs } = this.#deps;
        const { name, wakeAt } = sub;
        const now = Date.now();
        const at = Math.max(now, dueAt);
        if (schedule === undefined) {
            // Another instance's POSTs in flight end without a word to this one, so it looks again sooner.
            const looks = registry.get(name)?.kind === 'check' || sub.outbox.messages.some(message => message.claimed);
            if (at === Infinity) this.#local.idle(key);
            this.#local.add({ name, key }, Math.min(at, sub.expiresAt, looks ? now + checkIntervalMs : at), at !== Infinity);
            return;
        }
        // A job that is on its way covers this, unless it is the one running now, early.
        if (at === Infinity || (wakeAt !== undefined && wakeAt !== jobAt && wakeAt > now && wakeAt <= at)) return;
        await schedule({ name, key, at }, at - now);
        await this.#change(key, sub, current => (current.wakeAt = at));
    }

    // Changes the record while it is still `sub` in the same phase; otherwise resolves `undefined`.
    async #change<R>(
        key: string,
        sub: Subscription,
        change: (current: Subscription, abandoned: string[]) => R,
        seen?: EventsRecord
    ): Promise<R | undefined> {
        let abandoned: string[] = [];
        const result = await update<Subscription, R | undefined>(
            this.#deps.storage,
            key,
            current => {
                abandoned = [];
                if (current?.generation !== sub.generation || current.phase !== sub.phase) return [current, undefined];
                const changed = change(current, abandoned);
                return [isStopped(current) && current.outbox.messages.length === 0 ? undefined : current, changed];
            },
            seen
        );
        if (abandoned.length > 0) this.#deps.report(new Error(`webhook subscription ${sub.id}: abandoned ${abandoned.join(', ')}`));
        return result;
    }

    // The record, after expiring it if its grant passed.
    async #load(key: string): Promise<EventsRecord | undefined> {
        const record = await this.#deps.storage.get(key);
        if (record === undefined || !isExpired(parse<Subscription>(record)!)) return record;
        return (await this.#remove(key, isExpired)) === undefined ? this.#deps.storage.get(key) : undefined;
    }

    // Only the caller whose write removed a live subscription runs onUnsubscribe.
    async #remove(key: string, when: (sub: Subscription) => boolean): Promise<Subscription | undefined> {
        const removed = await update<Subscription, Subscription | undefined>(this.#deps.storage, key, current => {
            if (current === undefined || !when(current)) return [current, undefined];
            return [current.phase !== 'live' && isExpired(current) ? undefined : stopping(current), current];
        });
        this.#local.idle(key);
        if (removed?.phase === 'live') await this.#unsubscribed(key, removed);
        return removed;
    }

    // Resolves to whether a `terminated` body now waits; a subscription still starting, whose URL may be unverified, gets none.
    async #end(key: string, error: EventsError, entry?: RegisteredEvent, generation?: string): Promise<boolean> {
        const sent = errorObject(error);
        try {
            JSON.stringify(sent);
        } catch (error_) {
            this.#deps.report(error_);
            delete sent.data;
        }
        const ended = await update<Subscription, Subscription | undefined>(this.#deps.storage, key, current => {
            if (current === undefined || current.phase === 'ended' || (generation ?? current.generation) !== current.generation)
                return [current, undefined];
            const outbox = emptyOutbox();
            if (current.phase === 'live') addControl(outbox, { type: 'terminated', error: sent });
            return [{ ...stopping(current), outbox, error: { kind: error.kind, message: sent.message, data: sent.data } }, current];
        });
        if (ended?.phase !== 'live') return false;
        await this.#unsubscribed(key, ended, entry);
        return true;
    }

    async #unsubscribed(key: string, sub: Subscription, entry = this.#deps.registry.get(sub.name)): Promise<void> {
        try {
            await entry?.definition.onUnsubscribe?.(contextOf(sub, AbortSignal.abort()), await entry.parseArguments(sub.arguments));
        } catch (error) {
            this.#deps.report(error);
        }
        await this.#change(key, { ...sub, phase: 'ended' }, current => delete current.stoppingUntil).catch(this.#deps.report);
    }
}
