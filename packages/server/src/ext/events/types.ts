import type { DeliveryMode } from '@modelcontextprotocol/core/ext/events';
import type { ServerContext, StandardSchemaWithJSON } from '@modelcontextprotocol/core-internal';
import type { EventsError } from '@modelcontextprotocol/core-internal/ext/events';

export type InferInput<S extends StandardSchemaWithJSON> = StandardSchemaWithJSON.InferInput<S>;
export type InferOutput<S extends StandardSchemaWithJSON> = StandardSchemaWithJSON.InferOutput<S>;

/**
 * The `ctx` of every event callback: the subscription it runs for. There is no
 * client request behind many calls (a webhook `check` timer, `emit()`, a lease
 * expiring), so it carries no request-scoped API.
 *
 * Experimental: Events (SEP-3415) is new; this API may change in a minor release.
 *
 * @experimental
 */
export interface EventContext {
    /** The event type name. */
    readonly name: string;
    /** An opaque id the SDK assigns to the subscription; pass it to `terminate`. */
    readonly subscriptionId: string;
    /** The subscriber, from `getPrincipal`; `null` without one. */
    readonly principal: string | null;
    /** How the subscription's events are delivered. */
    readonly mode: DeliveryMode;
    /**
     * Aborts when the request or the subscription ends. For a webhook subscription in `storage` it aborts only when
     * the subscribe fails or a `check` times out, so clean up in `onUnsubscribe`.
     */
    readonly signal: AbortSignal;
}

/**
 * The `ctx` of `check`: an {@linkcode EventContext} plus the client's hints.
 *
 * Experimental: Events (SEP-3415) is new; this API may change in a minor release.
 *
 * @experimental
 */
export interface CheckContext extends EventContext {
    /** Return at most this many events, and set `hasMore` when more are waiting. */
    readonly maxEvents?: number;
    /** The client wants no events older than this many milliseconds. */
    readonly maxAgeMs?: number;
}

/**
 * One event as an author produces it. The SDK fills `name` and `cursor`, and
 * `timestamp` when absent; `emit()` also fills `eventId` when absent.
 *
 * Experimental: Events (SEP-3415) is new; this API may change in a minor release.
 *
 * @experimental
 */
export interface EventInput<P = Record<string, unknown>> {
    /** The upstream event's stable id, for deduplication: required in a `check` result; `emit()` generates one when absent. */
    eventId?: string;
    /**
     * ISO 8601 time the event happened, by which `maxAgeMs` judges a `check` event (an emitted event is aged from
     * its `emit()` call). Without it the SDK uses the time it read the event (the `check` run that returned it, or
     * the `emit()` call), so `maxAgeMs` cannot skip a `check` event without one.
     */
    timestamp?: string;
    /** The payload, valid against the event type's `payloadSchema`. */
    data: P;
    _meta?: Record<string, unknown>;
}

/**
 * What `check` returns: the events since the cursor it was given, and the cursor to resume from.
 *
 * Experimental: Events (SEP-3415) is new; this API may change in a minor release.
 *
 * @experimental
 */
export interface EventResult<P = Record<string, unknown>> {
    /**
     * Each with an `eventId` that stays the same whenever `check` returns the event again, as a replay does; the SDK
     * drops an event without one (a non-empty string) and reports it to `onerror`.
     */
    events: Array<EventInput<P> & { eventId: string }>;
    /** Where the next `check` resumes; `null` when the upstream cannot resume. */
    cursor: string | null;
    /**
     * How long a poll client should wait before polling again. It is sent rounded up to whole milliseconds and at
     * most half of `pollSubscriptionTtlMs`; a value that is not a finite number sends `defaultNextPollMs`.
     */
    nextPollMs?: number;
    /** The upstream lost history since the cursor it was given. Ignored with `cursor: null`, which has no position to skip past. */
    truncated?: boolean;
    /** More events are waiting beyond `ctx.maxEvents`. */
    hasMore?: boolean;
}

export interface EventDefinitionBase<I extends StandardSchemaWithJSON, P extends StandardSchemaWithJSON> {
    description?: string;
    /** Schema for the subscription `arguments`; absent means any object. */
    inputSchema?: I;
    /** Schema for `data` in delivered events. It must describe an object, as `data` always is: any other JSON Schema root throws `TypeError`. */
    payloadSchema: P;
    _meta?: Record<string, unknown>;
    /**
     * Runs when a subscription starts, on the process that starts it. Throw an `EventsError` to refuse it. Other
     * processes (after a restart, or other replicas) deliver to a webhook subscription in a store that outlives the
     * process or is shared, refresh it and may end it (running `onUnsubscribe`) without running `onSubscribe`, so keep
     * what its delivery needs (an upstream watcher that calls `emit()`, say) outside any one process.
     */
    onSubscribe?(ctx: EventContext, args: InferOutput<I>): void | Promise<void>;
    /**
     * Runs when a subscription ends, by request, expiry or termination; keep it idempotent. For a webhook subscription
     * in a store that outlives the process or is shared, it may run on a process that never ran its `onSubscribe`,
     * on each of several replicas racing on a `delete()` that is not atomic, or not at all for a record the store
     * dropped first.
     */
    onUnsubscribe?(ctx: EventContext, args: InferOutput<I>): void | Promise<void>;
    /** Turns delivery modes off; every mode the server offers is on otherwise. */
    delivery?: { poll?: false; push?: false; webhook?: false };
}

/**
 * The default kind of event type: the SDK calls `check` to read what happened
 * since a cursor. After a disconnect or a restart, clients resume from their
 * cursor for as long as the upstream still accepts it.
 *
 * Experimental: Events (SEP-3415) is new; this API may change in a minor release.
 *
 * @experimental
 */
export interface CheckEventDefinition<I extends StandardSchemaWithJSON, P extends StandardSchemaWithJSON>
    extends EventDefinitionBase<I, P> {
    emitOnly?: false;
    /**
     * The events since `cursor`, and the cursor to resume from. A subscription that starts from now begins with a call
     * with `cursor: null` whose events the SDK drops: it takes only the cursor returned. A type without replay returns
     * `cursor: null`, so after that first call the SDK calls `check` with `null` every time and sends the events each
     * call returns: return what happened since the previous call for the same `ctx.subscriptionId`. A webhook refresh
     * without a cursor, served by a process that did not watch the subscription, continues it there: that process's
     * first call drops its events only for a type that returns a cursor. Poll serves a type without replay one
     * subscription per lease (principal, event name and arguments), so clients that share a lease, as every caller does
     * on a server without `getPrincipal`, split its events between them, and a client's first poll on an existing lease
     * can return events from before it subscribed. A poll client that waits longer than `pollSubscriptionTtlMs` between
     * polls starts a new lease each time and gets nothing. Clients that need every event use push or webhook. Every
     * mode sets `ctx.maxEvents` (poll from the request, 100 by default, which the server caps at 1 000; push and
     * webhook to 100): return at most that many events and set `hasMore` when more are waiting. After a page with more
     * waiting that moved on (had events or a new cursor), push runs the next `check` at once, and webhook once every
     * event of that page has been acknowledged or abandoned.
     */
    check(ctx: CheckContext, args: InferOutput<I>, cursor: string | null): EventResult<InferInput<P>> | Promise<EventResult<InferInput<P>>>;
    match?: never;
    transform?: never;
    /** A `check` type has replay when `check` returns cursors; return `cursor: null` for none. */
    replay?: never;
}

/**
 * An event type fed by `emit()` on its handle. Poll clients read a bounded
 * in-memory buffer, and push and webhook subscriptions that pass a cursor
 * replay it first unless `replay` is `false`; events emitted before a restart
 * are lost, and so is anything older than the buffer holds. With `storage`,
 * every mode reads the stored log instead, which survives a restart.
 *
 * Experimental: Events (SEP-3415) is new; this API may change in a minor release.
 *
 * @experimental
 */
export interface EmitOnlyEventDefinition<I extends StandardSchemaWithJSON, P extends StandardSchemaWithJSON>
    extends EventDefinitionBase<I, P> {
    emitOnly: true;
    check?: never;
    /** Whether a broadcast event goes to a subscription with these arguments; absent means every subscription. */
    match?(ctx: EventContext, event: EventInput<InferOutput<P>>, args: InferOutput<I>): boolean;
    /** The event as this subscription receives it; its result is parsed with `payloadSchema`, as an emitted event's data is. */
    transform?(ctx: EventContext, event: EventInput<InferOutput<P>>, args: InferOutput<I>): EventInput<InferInput<P>>;
    /**
     * `false` gives the type no replay: every cursor sent, in every mode, is `null` and `truncated` is always `false`,
     * so a client's cursor and `maxAgeMs` are ignored and nothing is replayed. Set it for an event type whose subscribers
     * never resume from a cursor, or on hosts whose processes share a webhook store but not an emit buffer (serverless
     * functions, several replicas), where a process that delivers to a subscription created before it started otherwise
     * reports a gap. Poll keeps each lease's place in the buffer, so callers that share a lease (the same principal,
     * event name and arguments) split its events between them.
     *
     * Experimental: Events (SEP-3415) is new; this API may change in a minor release.
     *
     * @default true
     * @experimental
     */
    replay?: boolean;
}

/**
 * An event type definition: `check` for the default kind, or `emitOnly: true`.
 *
 * Experimental: Events (SEP-3415) is new; this API may change in a minor release.
 *
 * @experimental
 */
export type EventDefinition<I extends StandardSchemaWithJSON, P extends StandardSchemaWithJSON> =
    | CheckEventDefinition<I, P>
    | EmitOnlyEventDefinition<I, P>;

/**
 * The handle `registerEvent` returns.
 *
 * Experimental: Events (SEP-3415) is new; this API may change in a minor release.
 *
 * @experimental
 */
export interface EventHandle {
    readonly name: string;
    /**
     * Changes the listed fields; live subscriptions continue. Only additive
     * schema changes belong here: register the name again for a breaking one.
     */
    update(
        changes: Partial<
            Pick<
                EventDefinitionBase<StandardSchemaWithJSON, StandardSchemaWithJSON>,
                'description' | 'inputSchema' | 'payloadSchema' | '_meta'
            >
        >
    ): void;
    /** Stops offering the event type and ends its subscriptions with a `notFound` error. */
    remove(): void;
    /**
     * Ends one subscription (`options.subscriptionId`), or every subscription of the type, with `error`. A push
     * stream gets the events emitted before it ahead of its `terminated` notification, unless the stream is being
     * abandoned: one whose client has more than 1 MiB unread, or reaches that while its last messages go out, gets
     * neither, as it is abandoned at once and its unread bytes dropped. Its response body errors, which a runtime
     * serving the web `Response` turns into an aborted HTTP response; under `toNodeHandler` the response ends once
     * the client reads what its socket already holds, or closes when the client disconnects. A poll lease answers
     * its next poll with `error`; a later poll for the same principal, event name and arguments, such as from
     * another client that shares the lease, starts a new lease and runs `onSubscribe` again.
     *
     * With `storage` it takes effect at once: events a subscription has not read from the log yet are not sent.
     */
    terminate(error: EventsError, options?: { subscriptionId?: string }): Promise<void>;
}

/**
 * The handle of an emit-only event type.
 *
 * Experimental: Events (SEP-3415) is new; this API may change in a minor release.
 *
 * @experimental
 */
export interface EmitOnlyEventHandle<P> extends EventHandle {
    /**
     * Publishes one event to every subscription whose `match` accepts it (every subscription without `match`),
     * shaped per subscription by `transform`. Route an event meant for one subscriber with `match`, on
     * `ctx.principal`: any caller can pass any arguments.
     *
     * With `storage` it rejects when the storage or `schedule` does, possibly after storing the event. Calling it
     * again is safe only with your own `eventId`: an event whose `eventId`, `data` and `_meta` the log already
     * holds is not added twice.
     */
    emit(input: EventInput<P>): Promise<void>;
}

/**
 * One webhook POST for a {@linkcode WebhookSender} to send.
 *
 * Experimental: Events (SEP-3415) is new; this API may change in a minor release.
 *
 * @experimental
 */
export interface WebhookSendRequest {
    url: string;
    headers: Readonly<Record<string, string>>;
    body: string;
    /** The URL's origin is in `trustedOrigins`, so the `https` and private-address rules do not apply. */
    trusted: boolean;
    /** Made for this POST alone; aborts when the SDK stops delivering to the subscription or stops waiting for this answer. */
    signal: AbortSignal;
}

/**
 * The receiver's answer, or why there was none.
 *
 * Experimental: Events (SEP-3415) is new; this API may change in a minor release.
 *
 * @experimental
 */
export type WebhookSendOutcome = { status: number; body: string } | { error: 'connection_refused' | 'timeout' | 'tls_error' };

/**
 * Sends webhook POSTs. Webhook delivery is on only when one is configured.
 * It sends the request as given, follows no redirects, and gives up after its
 * own timeout with `{ error: 'timeout' }`. A POST with no answer more than 60
 * seconds after its attempt started, other than the one a `redeliver()` call
 * waits for, counts as a `timeout` the next time webhook delivery is used (a
 * waiting `settled()` looks once a second): its `signal` aborts and a late
 * answer is ignored. It should resolve rather than reject; a sender that
 * rejects is reported to `onerror` and its POST fails as `connection_refused`,
 * so an event delivery is retried, or handed to `webhookRetryQueue`, as after
 * any failed attempt, and an endpoint verification fails.
 * It must refuse private addresses itself, as `nodeWebhookSender()` does.
 *
 * Experimental: Events (SEP-3415) is new; this API may change in a minor release.
 *
 * @experimental
 */
export type WebhookSender = (request: WebhookSendRequest) => Promise<WebhookSendOutcome>;

/**
 * A stored webhook subscription.
 *
 * Experimental: Events (SEP-3415) is new; this API may change in a minor release.
 *
 * @experimental
 */
export interface WebhookSubscriptionRecord {
    id: string;
    principal: string;
    name: string;
    /** The subscription arguments as the client sent them (JSON); the SDK parses them with the event type's `inputSchema` before it passes them to a callback. */
    arguments: Record<string, unknown>;
    url: string;
    secret: string;
    previousSecret?: { secret: string; expiresAt: number };
    expiresAt: number;
    createdAt: number;
}

/**
 * Where webhook subscriptions live. Records hold webhook secrets: protect the
 * storage accordingly. The SDK treats a record with `expiresAt <= now` as
 * expired: it deletes it and calls the event type's `onUnsubscribe`, so a
 * store that drops records itself should keep each one a while past
 * `expiresAt`. Several server replicas may share one store.
 *
 * Experimental: Events (SEP-3415) is new; this API may change in a minor release.
 *
 * @experimental
 */
export interface WebhookSubscriptionStore {
    get(id: string): Promise<WebhookSubscriptionRecord | undefined>;
    put(record: WebhookSubscriptionRecord): Promise<void>;
    /** Resolves `true` when a record was deleted. */
    delete(id: string): Promise<boolean>;
    listByName(name: string): AsyncIterable<WebhookSubscriptionRecord>;
}

/**
 * A failed webhook event POST that `webhookRetryQueue` holds for its next attempt: pass it to `redeliver()` once
 * `delayMs` has passed. It carries no secret, and only strings and numbers, so a queue may keep it as JSON.
 *
 * Experimental: Events (SEP-3415) is new; this API may change in a minor release.
 *
 * @experimental
 */
export interface WebhookRedelivery {
    /** The subscription the POST goes to. */
    readonly subscriptionId: string;
    /** The subscription record's `createdAt` at the hand-off; a subscription created again since drops the redelivery. */
    readonly createdAt: number;
    /** The POST's `webhook-id`, which every attempt keeps. */
    readonly webhookId: string;
    /** The event body exactly as last POSTed. */
    readonly body: string;
    /** The attempts made so far. */
    readonly attempts: number;
    /** The wait before the next attempt, from `webhookRetryDelaysMs`. */
    readonly delayMs: number;
}

/**
 * A value in an {@linkcode EventsStorage}, with the version the SDK gave it.
 *
 * Experimental: Events (SEP-3415) is new; this API may change in a minor release.
 *
 * @experimental
 */
export interface EventsRecord {
    value: string;
    version: string;
}

/**
 * Part of a log in an {@linkcode EventsStorage}.
 *
 * Experimental: Events (SEP-3415) is new; this API may change in a minor release.
 *
 * @experimental
 */
export interface EventsLogPage {
    /** In ascending order of `seq`. */
    entries: Array<{ seq: number; value: string }>;
    /** The last `seq` ever appended, or 0. Read it with `entries` or before them, never after. */
    head: number;
}

/**
 * Storage that every instance of a server shares: records, and append-only logs. Keys and values are opaque, and
 * a read must see every write that finished before it. Records hold webhook secrets and can reach 1 MiB.
 *
 * Delete a log's oldest entries whenever you like, as long as its `head` stays: a subscriber that had not
 * read them is told of a gap.
 *
 * Experimental: Events (SEP-3415) is new; this API may change in a minor release.
 *
 * @experimental
 */
export interface EventsStorage {
    get(key: string): Promise<EventsRecord | undefined>;
    /**
     * Atomically stores `next` (`undefined` deletes) if the record's version is `expectedVersion` (`undefined`: if
     * there is no record), and resolves to whether it did.
     */
    swap(key: string, expectedVersion: string | undefined, next: EventsRecord | undefined): Promise<boolean>;
    /** Every record key that starts with `prefix`, taken literally. */
    keys(prefix: string): Promise<string[]>;
    /** Atomically adds an entry whose `seq` is the log's `head` plus one, unless the log holds an entry with this `id`. */
    append(log: string, id: string, value: string): Promise<void>;
    /** The first `limit` entries (which may be 0) whose `seq` is above `after`. */
    read(log: string, after: number, limit: number): Promise<EventsLogPage>;
}

/**
 * Webhook work for `deliver()`. It is plain JSON with no secret or event in it, and is safe to run early or twice.
 *
 * Experimental: Events (SEP-3415) is new; this API may change in a minor release.
 *
 * @experimental
 */
export interface EventsJob {
    /** The event type. A job with only a name covers all of its webhook subscriptions. */
    readonly name: string;
    /** Set by the SDK: one subscription. */
    readonly key?: string;
    /** Set by the SDK: a share of the type's subscriptions. */
    readonly keys?: readonly string[];
    /** Set by the SDK: when the job is due. */
    readonly at?: number;
}

/**
 * Options for `new EventsExtension(options)`. Durations are in milliseconds;
 * every number must be positive and finite, and the counts
 * (`maxSubscriptions`, `emitBuffer.maxEvents`) and the durations clients
 * receive (`webhookTtlMs`, `heartbeatMs`, `defaultNextPollMs`) whole numbers.
 *
 * Experimental: Events (SEP-3415) is new; this API may change in a minor release.
 *
 * @experimental
 */
export interface EventsOptions {
    /**
     * Keeps emitted events, webhook subscriptions, their cursors and their retries outside the process, so any
     * instance serves every delivery mode. It replaces `emitBuffer`, `webhookStore`, `webhookRetryQueue` and
     * `replay: false`, which throw `TypeError` with it. `maxSubscriptions` then counts webhook subscriptions across
     * the storage, apart from each process's poll leases and push streams.
     */
    storage?: EventsStorage;
    /**
     * With `storage`, replaces the timers of webhook delivery: have `job` passed to `deliver()` after `delayMs`, on
     * any instance. The SDK awaits the result. Also call `deliver()` without a job periodically, for `check` types,
     * expiry and lost jobs.
     */
    schedule?: (job: EventsJob, delayMs: number) => unknown;
    /** The longest webhook subscription TTL granted. Set it with `webhookSender` (and `getPrincipal`) to turn webhook delivery on. */
    webhookTtlMs?: number;
    /** Sends webhook POSTs; set together with `webhookTtlMs`. */
    webhookSender?: WebhookSender;
    /** Where webhook subscriptions live; in memory by default. */
    webhookStore?: WebhookSubscriptionStore;
    /**
     * The waits between the attempts of a webhook POST that gets no answer, or a status other than 2xx, 410 and 413:
     * an event delivery, or a `gap` or `terminated` body. The POST goes again after each wait under the same
     * `webhook-id`, up to one attempt more than there are waits; once the last fails too, the SDK gives it up (an event
     * is abandoned). `[]` makes one attempt. Each wait is a whole number from 1 to 2147483647. The SEP suggests 3 to 5
     * attempts within 10 to 15 minutes.
     *
     * Experimental: Events (SEP-3415) is new; this API may change in a minor release.
     *
     * @default [5000, 30000, 120000, 300000]
     * @experimental
     */
    webhookRetryDelaysMs?: readonly number[];
    /**
     * Takes over the waits between the attempts of webhook event POSTs that have no position: those of an emit-only
     * type with `replay: false`, or of a `check` type that returns `cursor: null`. When such a POST fails (no answer, a
     * sender that rejects, or a status other than 2xx, 410 and 413), and a wait is left in `webhookRetryDelaysMs`, the
     * SDK calls this instead of waiting in this process, so a host whose processes do not live through the wait
     * (serverless functions) keeps long retry windows: send the redelivery to an SQS queue with a delay, or to a
     * scheduler, and pass it to `redeliver()`, on any server that shares the webhook store, once `delayMs` has passed.
     * While the subscription's delivery is suspended the POST stays in this process and waits for a refresh; the
     * redeliveries already queued are not paused, as suspension is per process.
     *
     * The redelivery carries the event body but no secret: whoever can write to the queue can have the server sign and
     * send a body to the subscriber, so protect the queue as you protect the webhook store.
     *
     * When delivery's own call rejects or throws, or has not settled 60 seconds after it was made (by the next time
     * webhook delivery is used), it is reported to `onerror`, and this process makes the attempt itself after
     * `delayMs`; `settled()` waits for the call, and for that attempt. When `redeliver()`'s hand-back call does so,
     * `redeliver()` rejects with that error instead: nothing is reported, and this process makes no attempt. A call
     * given up on may still have reached the queue, so the POST can then be attempted twice under one `webhook-id`.
     * Event types with replay keep their retries in this process, as do `gap` and `terminated` bodies.
     *
     * Experimental: Events (SEP-3415) is new; this API may change in a minor release.
     *
     * @experimental
     */
    webhookRetryQueue?: (redelivery: WebhookRedelivery) => Promise<void>;
    /** Exact origins (`scheme://host:port`) exempt from the `https` and private-address rules for webhook URLs. For development. */
    trustedOrigins?: readonly string[];
    /** Who the request is from. Required for webhook delivery; poll and push use it when set. There is no default. */
    getPrincipal?: (ctx: ServerContext) => string | null | Promise<string | null>;
    /** Bounds of the in-memory buffer that emit-only event types are polled and replayed from. */
    emitBuffer?: { maxAgeMs?: number; maxEvents?: number };
    /** How long a poll subscription lives without a poll. Every `nextPollMs` sent is at most half of it. */
    pollSubscriptionTtlMs?: number;
    /** The push heartbeat interval granted when the client suggests none, and the longest granted. */
    heartbeatMs?: number;
    /**
     * The wait between two `check` runs of a push or webhook subscription, except after a page with more waiting
     * (`hasMore`) that made progress (it had events or a new cursor): push runs the next `check` at once, and webhook as
     * soon as every event of that page has been acknowledged or abandoned.
     */
    checkIntervalMs?: number;
    /** The `nextPollMs` sent when `check` gives none, capped at half of `pollSubscriptionTtlMs`; setting it over that half throws `TypeError`. */
    defaultNextPollMs?: number;
    /**
     * The most subscriptions this process serves at once, counting poll leases, push streams and the webhook
     * subscriptions it created or is still creating (not those it only refreshes); more are refused with `resourceExhausted`
     * (`data.limit: 'subscriptions'`). With `getPrincipal` set, each principal may hold a quarter of them (at least
     * one; for a new webhook subscription, counting also the webhook subscriptions this process only refreshes for it),
     * and so may all callers without a principal together; more are refused with
     * `data.limit: 'principalSubscriptions'`. Without `getPrincipal` only the process-wide limit applies.
     * @default 1024
     */
    maxSubscriptions?: number;
    /** Receives errors nothing else can report (dropped payloads, hook failures, invalid `x-mcp-header` annotations). Default: `console.warn`. */
    onerror?: (error: Error) => void;
}
