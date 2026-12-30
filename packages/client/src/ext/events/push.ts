import type { EventOccurrence, EventsActiveNotificationParams } from '@modelcontextprotocol/core/ext/events';
import {
    EventNotificationParamsSchema,
    EVENTS_ACTIVE_NOTIFICATION,
    EVENTS_ERROR_NOTIFICATION,
    EVENTS_EVENT_NOTIFICATION,
    EVENTS_HEARTBEAT_NOTIFICATION,
    EVENTS_STREAM_METHOD,
    EVENTS_TERMINATED_NOTIFICATION,
    EventsActiveNotificationParamsSchema,
    EventsErrorNotificationParamsSchema,
    EventsHeartbeatNotificationParamsSchema,
    EventsTerminatedNotificationParamsSchema
} from '@modelcontextprotocol/core/ext/events';
import type { JSONRPCNotification } from '@modelcontextprotocol/core-internal';
import { ProtocolError, SUBSCRIPTION_ID_META_KEY } from '@modelcontextprotocol/core-internal';
import { EventsError } from '@modelcontextprotocol/core-internal/ext/events';
import { DEFAULT_REQUEST_TIMEOUT_MSEC, SdkError, SdkErrorCode } from '@modelcontextprotocol/core-internal/public';
import type * as z from 'zod/v4';

import { isAuthSeamEscape } from '../../client/authSeam';
import type { StreamEnd, StreamHandle } from '../../client/client';
import { clientInternals } from '../../client/client';
import { connectionClosed, DriverLoop, endsSubscription, isHeaderMismatch, jitteredDelay, MAX_TIMER_DELAY_MS, reportGap } from './recovery';
import { asEventsError } from './request';
import type { Driver, DriverContext } from './subscription';

// No message for this many granted heartbeat intervals, counted from `active`, means the stream is dead (SEP-3415 §Push).
const DEAD_AFTER_HEARTBEATS = 3;
// A stream that stayed open this long after its `active`, or for its whole grant if that is shorter, resets the reconnect backoff.
const STABLE_STREAM_MS = 5000;

// How a stream ended: with the server's error (a `terminated` frame or an error response) or a failed send, or without an error.
interface Ending {
    error?: unknown;
}

// The first stream of a subscription that may fall back ended before a valid `active`, with `cause`, which is not the server's refusal.
export class PushUnavailableError extends Error {
    constructor(name: string, cause: unknown) {
        super(`${EVENTS_STREAM_METHOD} for '${name}' failed before its first ${EVENTS_ACTIVE_NOTIFICATION}; subscribing by poll instead`, {
            cause
        });
    }
}

function endingOf(end: StreamEnd): Ending {
    return end.cause === 'remote' && end.error !== undefined ? { error: asEventsError(end.error) } : {};
}

// A pushed event as every mode yields it: without the stream's subscription id in `_meta`, and without `_meta` when nothing else is in it.
function withoutStreamId(event: EventOccurrence): EventOccurrence {
    if (event._meta === undefined || !(SUBSCRIPTION_ID_META_KEY in event._meta)) return event;
    const { _meta: meta, ...occurrence } = event;
    const rest = Object.fromEntries(Object.entries(meta).filter(([key]) => key !== SUBSCRIPTION_ID_META_KEY));
    return Object.keys(rest).length === 0 ? occurrence : { ...occurrence, _meta: rest };
}

// Push delivery (SEP-3415 #push-based-delivery): one `events/stream` at a time, reopened from the last cursor after a jittered delay whenever it ends, or once the loop has taken half of a full queue after the driver closed it.
export class PushDriver<T> implements Driver {
    readonly #context: DriverContext<T>;
    readonly #loop: DriverLoop<T>;
    // A first stream that cannot work rejects start() with PushUnavailableError, for subscribe() to poll instead.
    readonly #fallback: boolean;
    // Reconnect delays taken since the last stream that stayed open for STABLE_STREAM_MS (or its grant) after its `active`.
    #attempt = 0;
    // A -32020 has been re-listed for since the last `active`.
    #mismatched = false;
    // The stream last opened; a terminated one stays registered until its final result arrives.
    #handle: StreamHandle | undefined;
    // Ends the wait for the open stream.
    #end: ((ending: Ending) => void) | undefined;
    // The open (or last) stream's heartbeat grant, from its last `active`; `undefined` until it has had one.
    #grantMs: number | undefined;
    // When the open (or last) stream had its first `active`.
    #activeAt: number | undefined;
    // Until the first valid `active`, the wait for it; from then on, the countdown to declaring the stream dead.
    #dead: ReturnType<typeof setTimeout> | undefined;
    // The driver closed the stream because the queue is full; it reopens once the queue has room.
    #paused = false;
    // A type that cannot resume has dropped events since the loop last took the queue down to half the limit.
    #dropping = false;

    constructor(context: DriverContext<T>, fallback = false) {
        this.#context = context;
        this.#loop = new DriverLoop(context, 'push');
        this.#fallback = fallback;
    }

    start(): Promise<void> {
        return this.#loop.start(() => this.#run(), { interrupt: () => this.#end?.({}) });
    }

    stop(): Promise<void> {
        return this.#loop.stop(async () => {
            await this.#handle?.close();
        });
    }

    // Reopens after every end until stopped; throws, ending the subscription, when an end calls for it.
    async #run(): Promise<void> {
        const loop = this.#loop;
        while (!loop.ended) {
            const { error } = await this.#open();
            if (loop.ended) return;
            // Only a stream that stayed open a while after its `active` resets the backoff, so streams that end at once back off too.
            if (this.#grantMs !== undefined && Date.now() - this.#activeAt! >= Math.min(this.#grantMs, STABLE_STREAM_MS)) this.#attempt = 0;
            if (this.#paused) {
                this.#paused = false;
                // Even when the loop has already taken a few, the reopen waits for half the queue to drain.
                await this.#context.queue.room?.();
                continue;
            }
            // A type without replay loses what happens until a stream is active again, which reports it once.
            if (this.#grantMs !== undefined) loop.lapsed();
            // A stream that ends before its first valid `active` (no grant yet) failed, as one that times out waiting for it does.
            const failure =
                error ??
                (this.#grantMs === undefined
                    ? new SdkError(
                          SdkErrorCode.InvalidResult,
                          `${EVENTS_STREAM_METHOD} ended before its first valid ${EVENTS_ACTIVE_NOTIFICATION}`
                      )
                    : undefined);
            if (failure !== undefined) await this.#recover(failure);
            await loop.sleep(jitteredDelay(this.#attempt++));
        }
    }

    // After a stream ended with `error`: throws when that ends the subscription, otherwise readies the reopen.
    async #recover(error: unknown): Promise<void> {
        // An `events/stream` is not sent through `request()`, so its first -32020 since the last `active` re-lists here, while mirroring.
        if (isHeaderMismatch(error) && !this.#mismatched && this.#context.connection.mirroring()) {
            this.#mismatched = true;
            await this.#context.connection.list(undefined, { signal: this.#loop.signal }).catch(() => {});
            return;
        }
        const { connection, subscription } = this.#context;
        // An auth failure, even one retried, says nothing about push itself.
        const unavailable =
            !(error instanceof EventsError) &&
            !isAuthSeamEscape(error) &&
            !endsSubscription(error) &&
            connectionClosed(connection, error) === undefined;
        if (this.#fallback && this.#loop.first && unavailable) throw new PushUnavailableError(subscription.name, error);
        await this.#loop.recover(error);
    }

    // Opens `events/stream` from the last cursor (no `heartbeatMs` suggestion) and resolves with how it ended.
    #open(): Promise<Ending> {
        const { connection, subscription } = this.#context;
        const { name, arguments: args } = subscription;
        const loop = this.#loop;
        const { maxAgeMs } = loop;
        const params = {
            name,
            ...(args !== undefined && { arguments: args }),
            cursor: loop.cursor,
            ...(maxAgeMs !== undefined && { maxAgeMs })
        };
        const headers = connection.paramHeadersFor(name, args);
        // A terminated stream whose final result has not arrived.
        void this.#handle?.close();
        this.#grantMs = undefined;
        this.#activeAt = undefined;
        return new Promise(resolve => {
            let ended = false;
            const end = (ending: Ending): void => {
                if (ended) return;
                ended = true;
                clearTimeout(this.#dead);
                this.#end = undefined;
                resolve(ending);
            };
            this.#end = end;
            // Bounded as listen() bounds its ack: with no valid `active` in time, the stream fails as a timed-out request does.
            this.#dead = setTimeout(
                () =>
                    this.#fault(
                        end,
                        new SdkError(
                            SdkErrorCode.RequestTimeout,
                            `${EVENTS_STREAM_METHOD}: no valid ${EVENTS_ACTIVE_NOTIFICATION} in time`,
                            {
                                timeout: DEFAULT_REQUEST_TIMEOUT_MSEC
                            }
                        )
                    ),
                DEFAULT_REQUEST_TIMEOUT_MSEC
            );
            try {
                this.#handle = clientInternals.openStream(
                    connection.client,
                    { method: EVENTS_STREAM_METHOD, params },
                    {
                        onNotification: notification => {
                            if (!ended) this.#frame(notification, end);
                        },
                        onEnd: streamEnd => end(endingOf(streamEnd))
                    },
                    Object.keys(headers).length === 0 ? undefined : { headers }
                );
            } catch (error) {
                end({ error });
            }
        });
    }

    // One frame of the open stream. `terminated` ends it with the server's error; `notifications/events/error` is reported as a retried failure.
    #frame(notification: JSONRPCNotification, end: (ending: Ending) => void): void {
        switch (notification.method) {
            case EVENTS_ACTIVE_NOTIFICATION: {
                const params = this.#parse(EventsActiveNotificationParamsSchema, notification);
                if (params === undefined) {
                    this.#fault(end, new SdkError(SdkErrorCode.InvalidResult, `Invalid ${EVENTS_ACTIVE_NOTIFICATION} params`));
                    return;
                }
                this.#active(params);
                break;
            }
            case EVENTS_EVENT_NOTIFICATION: {
                const params = this.#parse(EventNotificationParamsSchema, notification);
                if (params === undefined) break;
                const { queue, subscription, connection } = this.#context;
                const before = this.#loop.cursor;
                const cursor = params.cursor ?? null;
                queue.push(withoutStreamId(params));
                this.#loop.setCursor(cursor);
                // A type that cannot resume would lose events on a reopen too, so a full queue drops its oldest one instead: one gap per episode, which ends as the push pause does, at half the limit.
                if (cursor === null) {
                    if (queue.trim?.() === true && !this.#dropping) {
                        this.#dropping = true;
                        reportGap(subscription, connection, null);
                        void queue.room?.().then(() => (this.#dropping = false));
                    }
                    break;
                }
                // A full queue closes the stream at an event that moved the cursor, so the reopen from it repeats nothing.
                if (queue.full && cursor !== before) {
                    this.#paused = true;
                    this.#fault(end, undefined);
                    return;
                }
                break;
            }
            case EVENTS_HEARTBEAT_NOTIFICATION: {
                const params = this.#parse(EventsHeartbeatNotificationParamsSchema, notification);
                if (params === undefined) break;
                this.#loop.setCursor(params.cursor ?? null);
                break;
            }
            case EVENTS_ERROR_NOTIFICATION: {
                const params = this.#parse(EventsErrorNotificationParamsSchema, notification);
                if (params === undefined) break;
                const { code, message, data } = params.error;
                this.#loop.retried(asEventsError(ProtocolError.fromError(code, message, data)));
                break;
            }
            case EVENTS_TERMINATED_NOTIFICATION: {
                const params = this.#parse(EventsTerminatedNotificationParamsSchema, notification);
                if (params === undefined) break;
                const { code, message, data } = params.error;
                end({ error: asEventsError(ProtocolError.fromError(code, message, data)) });
                return;
            }
        }
        this.#alive(end);
    }

    // Every `active` carries the heartbeat grant and the position delivery starts from; `truncated` reports a gap.
    #active(params: EventsActiveNotificationParams): void {
        const cursor = params.cursor ?? null;
        this.#grantMs = params.heartbeatMs;
        this.#activeAt ??= Date.now();
        this.#mismatched = false;
        this.#loop.succeeded(cursor, params.truncated === true);
        this.#loop.setCursor(cursor);
        this.#loop.subscribed();
    }

    // From `active` on, every message restarts the countdown to declaring the stream dead, unless a callback in the frame already ended it.
    #alive(end: (ending: Ending) => void): void {
        if (this.#grantMs === undefined || this.#end !== end) return;
        clearTimeout(this.#dead);
        this.#dead = setTimeout(() => this.#fault(end, undefined), Math.min(DEAD_AFTER_HEARTBEATS * this.#grantMs, MAX_TIMER_DELAY_MS));
    }

    // Ends the open stream from this side, with `error` for the recovery to judge, and closes its request.
    #fault(end: (ending: Ending) => void, error: unknown): void {
        end(error === undefined ? {} : { error });
        void this.#handle?.close();
    }

    // The frame's params, or `undefined` (reported to onerror) when they do not match the schema.
    #parse<S extends z.ZodType>(schema: S, notification: JSONRPCNotification): z.output<S> | undefined {
        const parsed = schema.safeParse(notification.params);
        if (parsed.success) return parsed.data;
        this.#context.connection.report(new Error(`Invalid ${notification.method} params: ${parsed.error.message}`));
        return undefined;
    }
}
