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
import { QUEUE_FULL_RETRY_MS, secretsOf, signedHeaders, STRANDED_AFTER_MS, untilAborted, verificationLimit } from './webhookEngine';
import type { WebhookDeps } from './webhookSubscriptions';
import { assertDelivery, grantMs, isExpired, notFound, ROTATION_GRACE_MS, subscriptionIdOf } from './webhookSubscriptions';

const PREFIX = 'webhook/';
// The subscriptions one call works on at once.
const CONCURRENCY = 16;
// After this long on one subscription, a run leaves the rest to its next job.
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
    // The cursor of the last refresh, when it was told of a gap; the next one carries it again if that answer was lost.
    gapCursor?: string | null;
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

// From a random start, so a call the host cuts short does not always miss the same keys.
function rotated(keys: string[]): string[] {
    const start = Math.floor(Math.random() * keys.length);
    return [...keys.slice(start), ...keys.slice(0, start)];
}

// Runs every key, then throws what failed.
async function each(keys: string[], task: (key: string) => Promise<unknown>): Promise<void> {
    const errors: unknown[] = [];
    const queue = rotated(keys).values();
    const work = async (): Promise<void> => {
        for (const key of queue) await task(key).catch((error: unknown) => errors.push(error));
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, work));
    if (errors.length > 1)
        throw new AggregateError(errors, `${errors.length} webhook subscriptions failed, the first with ${String(errors[0])}`);
    if (errors.length > 0) throw errors[0];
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
            if (existing?.phase === 'starting') {
                await sleep(WAIT_MS);
            } else if (existing?.phase === 'live') {
                result = await this.#refresh(key, existing, secret, from, ttl);
            } else {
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
                    current === undefined || current.phase === 'ended' ? [starting, true] : [current, false]
                );
                if (reserved) result = await this.#create(key, starting, valid, from, ttl, ctx.mcpReq.signal);
            }
            if (result === undefined) continue;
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

    async #create(
        key: string,
        starting: Subscription,
        { entry, args }: ValidSubscription,
        from: string | null,
        ttl: number,
        signal: AbortSignal
    ): Promise<SubscribeEventsResult> {
        const { storage, report } = this.#deps;
        const ctx = contextOf(starting, signal);
        let subscribed = false;
        try {
            await this.#assertCapacity(key);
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
            const expiresAt = Date.now() + ttl;
            const started = await this.#change(key, starting, (current, abandoned) => {
                current.phase = 'live';
                current.expiresAt = expiresAt;
                // The answer tells of this page's truncation.
                admit(current.outbox, { ...start, truncated: false }, pagesOn(start, from), abandoned);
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
            // A later create of this id now owns whatever onSubscribe set up for it.
            const replaced = await update<Subscription, boolean>(storage, key, current =>
                current?.generation === starting.generation ? [undefined, false] : [current, current?.phase === 'live']
            ).catch(report);
            if (subscribed && replaced !== true) await this.#unsubscribed(starting, entry);
            throw error;
        }
    }

    // Counted after `key` was reserved, so concurrent creates cannot all pass.
    async #assertCapacity(key: string, reap = true): Promise<void> {
        const keys = await this.#deps.storage.keys(PREFIX);
        const others = keys.filter(other => other !== key);
        const own = others.filter(other => other.split('/')[2] === key.split('/')[2]);
        try {
            this.#deps.validator.assertCounts(others.length, own.length);
        } catch (error) {
            if (!reap) throw error;
            await each(
                [own, others].flatMap(group => rotated(group).slice(0, REAP_SAMPLE / 2)),
                other => this.#load(other)
            );
            await this.#assertCapacity(key, false);
        }
    }

    // The subscription is live, so the client's cursor moves nothing (SEP-3415).
    #refresh(
        key: string,
        existing: Subscription,
        secret: string,
        from: string | null,
        ttl: number
    ): Promise<SubscribeEventsResult | undefined> {
        return this.#change(key, existing, current => {
            const now = Date.now();
            const { outbox } = current;
            if (secret !== current.secret) current.previousSecret = { secret: current.secret, expiresAt: now + ROTATION_GRACE_MS };
            current.secret = secret;
            current.expiresAt = now + ttl;
            const untold = outbox.told < outbox.lost;
            const truncated = untold || current.gapCursor === from;
            current.gapCursor = untold ? from : undefined;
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
        const deadline = Date.now() + RUN_BUDGET_MS;
        let unread = true;
        let failure: { error: unknown } | undefined;
        for (;;) {
            const seen = await this.#load(key);
            const sub = parse<Subscription>(seen);
            if (sub === undefined || sub.phase === 'starting') {
                this.#local.idle(key);
                return;
            }
            // Another deployment may serve a type this one has not registered.
            const entry = sub.phase === 'live' && failure === undefined ? registry.get(sub.name) : undefined;
            const from = sub.outbox.position;
            let page: Batch | undefined;
            if (entry !== undefined && (unread || sub.outbox.more) && hasRoom(sub.outbox)) {
                try {
                    page = await this.#read(entry, contextOf(sub), await entry.parseArguments(sub.arguments), from);
                } catch (error) {
                    if (error instanceof EventsError && TERMINAL_KINDS.has(error.kind)) await this.#end(key, error, entry, sub.generation);
                    else failure = { error };
                    continue;
                }
            }
            const inTime = Date.now() < deadline;
            const step = await this.#change(
                key,
                sub,
                (current, abandoned) => {
                    const { outbox } = current;
                    // Another run added a page meanwhile, so this one is read again; a page without replay cannot be.
                    const stale = page !== undefined && page.position !== null && outbox.pages !== sub.outbox.pages;
                    if (page !== undefined && !stale) admit(outbox, page, pagesOn(page, from), abandoned);
                    else if (entry !== undefined && unread && !stale) outbox.more = true;
                    return { current, stale, attempts: inTime ? claim(outbox, retryDelaysMs, abandoned) : [] };
                },
                seen
            );
            if (step === undefined) continue;
            const { current, stale, attempts } = step;
            unread = stale;
            if (attempts.length > 0) {
                await this.#send(key, current, attempts);
                continue;
            }
            const more = entry !== undefined && (stale || (current.outbox.more === true && hasRoom(current.outbox)));
            if (more && inTime) continue;
            await this.#scheduleNext(key, current, more ? 0 : nextDue(current.outbox), jobAt);
            if (failure !== undefined) throw failure.error;
            return;
        }
    }

    async #read(entry: RegisteredEvent, ctx: CheckContext, args: Record<string, unknown>, from: string | null): Promise<Batch> {
        const { log, report } = this.#deps;
        if (entry.kind === 'check') return checkedBatch(entry, from, await entry.definition.check!(ctx, args, from), ctx.maxAgeMs, report);
        const page = await log.read(entry, ctx, args, from);
        const events = await Promise.all(page.events.map(event => checkedSelection(entry, event, report)));
        return { ...page, events: events.filter((event): event is EventOccurrence => event !== undefined) };
    }

    async #send(key: string, sub: Subscription, attempts: Attempt[]): Promise<void> {
        const outcomes = await Promise.all(attempts.map(({ webhookId, body }) => this.#post(sub, webhookId, body)));
        await this.#change(key, sub, ({ outbox }, abandoned) => {
            for (const [index, attempt] of attempts.entries())
                settle(outbox, attempt, outcomes[index]!, this.#deps.retryDelaysMs, abandoned);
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
                return [current.phase === 'ended' && current.outbox.messages.length === 0 ? undefined : current, changed];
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
        const removed = await update<Subscription, Subscription | undefined>(this.#deps.storage, key, current =>
            current !== undefined && when(current) ? [undefined, current] : [current, undefined]
        );
        this.#local.idle(key);
        if (removed?.phase === 'live') await this.#unsubscribed(removed);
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
            return [{ ...current, phase: 'ended', outbox, error: { kind: error.kind, message: sent.message, data: sent.data } }, current];
        });
        if (ended?.phase !== 'live') return false;
        await this.#unsubscribed(ended, entry);
        return true;
    }

    async #unsubscribed(sub: Subscription, entry = this.#deps.registry.get(sub.name)): Promise<void> {
        try {
            await entry?.definition.onUnsubscribe?.(contextOf(sub, AbortSignal.abort()), await entry.parseArguments(sub.arguments));
        } catch (error) {
            this.#deps.report(error);
        }
    }
}
