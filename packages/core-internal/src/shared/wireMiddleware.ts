import { SdkError, SdkErrorCode } from '../errors/sdkErrors';
import type {
    AuthInfo,
    HandlerResultTypeMap,
    JSONRPCNotification,
    JSONRPCRequest,
    JSONRPCResponse,
    NotificationMethod,
    NotificationTypeMap,
    RequestId,
    RequestMethod,
    RequestTypeMap,
    Result
} from '../types/index';
import {
    CLIENT_CAPABILITIES_META_KEY,
    CLIENT_INFO_META_KEY,
    PROTOCOL_VERSION_META_KEY,
    ProtocolError,
    SUBSCRIPTION_ID_META_KEY
} from '../types/index';
import type { WireCodec } from '../wire/codec';
import { isSpecNotificationMethod, isSpecRequestMethod } from '../wire/codec';
import type { Transport, TransportSendOptions } from './transport';

type Middleware<MessageT, ContextT, NextT, ResultT> = (message: MessageT, ctx: ContextT, next: NextT) => ResultT | Promise<ResultT>;
type AnyMessage = JSONRPCRequest | JSONRPCNotification;

export type MiddlewareMethod = RequestMethod | NotificationMethod | (string & {});

/** What middleware knows about a notification. */
export interface NotificationContext {
    /** The HTTP caller that sent the notification, or that gets it through `mcpReq.notify` or a listen stream. */
    readonly http?: { readonly authInfo?: AuthInfo };
    /** Only a received request has this. */
    readonly mcpReq?: undefined;
    /** Only a sent request has this. */
    readonly signal?: undefined;
}

/** What middleware knows about a request this side sends. */
export interface OutgoingRequestContext {
    /** Aborts once the caller stops waiting, as on a cancellation, timeout or close. */
    readonly signal: AbortSignal;
    /** Only a notification or a received request has this. */
    readonly http?: undefined;
}

/**
 * Middleware around a message this side receives (see `Protocol.useIncoming`).
 * Without a core method `M`, the message may be a request or a notification.
 *
 * @experimental
 */
export type IncomingMiddleware<ContextT, M extends string = string> = [M] extends [RequestMethod]
    ? Middleware<JSONRPCRequest, ContextT, (request: JSONRPCRequest, ctx?: ContextT) => Promise<Result>, Result>
    : [M] extends [NotificationMethod]
      ? Middleware<JSONRPCNotification, NotificationContext, (notification: JSONRPCNotification) => Promise<unknown>, unknown>
      : Middleware<
            AnyMessage,
            ContextT | NotificationContext,
            (message: AnyMessage, ctx?: ContextT | NotificationContext) => Promise<Result>,
            Result | void
        >;

/**
 * Middleware around a message this side sends (see `Protocol.useOutgoing`).
 * Without a core method `M`, the message may be a request or a notification.
 *
 * @experimental
 */
export type OutgoingMiddleware<M extends string = string> = [M] extends [RequestMethod]
    ? OutgoingRequestMiddleware<M>
    : [M] extends [NotificationMethod]
      ? Middleware<NotificationTypeMap[M], NotificationContext, (notification: NotificationTypeMap[M]) => Promise<unknown>, unknown>
      : Middleware<AnyMessage, OutgoingRequestContext | NotificationContext, (message: AnyMessage) => Promise<Result>, Result | void>;

export type OutgoingRequestMiddleware<M extends RequestMethod> = Middleware<
    RequestTypeMap[M],
    OutgoingRequestContext,
    (request: RequestTypeMap[M]) => Promise<HandlerResultTypeMap[M]>,
    HandlerResultTypeMap[M]
>;

/** The middleware hooks of an extension's context. They run outside the application's middleware. */
export interface ExtensionMiddlewareHooks<ContextT> {
    /** Middleware around each `method` request or notification this side receives. See `Protocol.useIncoming`. */
    useIncoming(method: RequestMethod, middleware: IncomingMiddleware<ContextT, RequestMethod>): void;
    /** The same, for a notification or a custom method. */
    useIncoming<M extends MiddlewareMethod>(method: M, middleware: IncomingMiddleware<ContextT, M>): void;
    useIncoming(method: MiddlewareMethod, middleware: IncomingMiddleware<ContextT>): void;
    /** Middleware around each `method` request or notification this side sends. See `Protocol.useOutgoing`. */
    useOutgoing<M extends RequestMethod, F extends OutgoingRequestMiddleware<M> = OutgoingRequestMiddleware<M>>(
        method: M,
        middleware: F
    ): void;
    /** The same, for a notification or a custom method. */
    useOutgoing<M extends MiddlewareMethod, F extends OutgoingMiddleware<M> = OutgoingMiddleware<M>>(method: M, middleware: F): void;
    useOutgoing(method: MiddlewareMethod, middleware: OutgoingMiddleware): void;
}

export interface PendingRequest {
    signal: AbortSignal;
    codec: WireCodec;
    onresponse: (response: JSONRPCResponse) => void;
    // Tells the peer to stop when middleware finishes without waiting for the response.
    cancel?: (sentId: RequestId) => void;
    // The id for a retry. A stream and the negotiation probe can't be retried.
    nextId?: () => RequestId;
    // The headers for the params as middleware left them.
    headers?: (params: JSONRPCRequest['params']) => TransportSendOptions['headers'];
}

type Direction = 'incoming' | 'outgoing';

const SDK_META_KEYS = new Set([
    PROTOCOL_VERSION_META_KEY,
    CLIENT_INFO_META_KEY,
    CLIENT_CAPABILITIES_META_KEY,
    SUBSCRIPTION_ID_META_KEY,
    'progressToken'
]);

const ANSWER_KEYS = new Set(['inputResponses', 'requestState']);

// Middleware replaces only the params, and the keys the SDK added come back if it drops them.
function paramsReplacer<T extends AnyMessage>(message: T): (changed: AnyMessage) => T {
    const { params: original, ...envelope } = message;
    const kept = Object.entries(original?._meta ?? {}).filter(([key]) => SDK_META_KEYS.has(key));
    const answers = Object.entries(original ?? {}).filter(([key]) => ANSWER_KEYS.has(key) && isSpecRequestMethod(message.method));
    return ({ params }) => {
        if (answers.length > 0) params = { ...Object.fromEntries(answers), ...params };
        for (const [key, value] of kept) {
            if (params?._meta?.[key] === undefined) params = { ...params, _meta: { ...params?._meta, [key]: value } };
        }
        return { ...envelope, ...(params && { params }) } as T;
    };
}

// The errors that failed a notification in its middleware rather than on the transport.
export const middlewareErrors = new WeakSet<Error>();

// Keeps a `next` that middleware never awaits from becoming an unhandled rejection.
export function handled<T>(promise: Promise<T>): Promise<T> {
    promise.catch(() => {});
    return promise;
}

// Runs the middleware on everything but a received request, which `Protocol` dispatches; package-internal.
export class WireMiddleware {
    private _entries: Array<{ direction: Direction; method: string; middleware: OutgoingMiddleware; owner: 'extension' | 'app' }> = [];
    private readonly _awaiting = new Map<string, (response: JSONRPCResponse) => void>();
    // From the id a call started with to the id it is waiting on, which a retry changes.
    private readonly _sentIds = new Map<string, RequestId>();
    // The calls that only their middleware may answer.
    private readonly _running = new Set<string>();
    private readonly _held = new Set<string>();

    constructor(private readonly _onerror: (error: Error) => void) {}

    add(direction: Direction, method: string, middleware: OutgoingMiddleware, owner: 'extension' | 'app'): () => void {
        const entry = { direction, method, middleware, owner };
        const index = owner === 'app' ? this._entries.length : this._entries.filter(other => other.owner === 'extension').length;
        this._entries.splice(index, 0, entry);
        return () => {
            this._entries = this._entries.filter(other => other !== entry);
        };
    }

    has(direction: Direction, method: string): boolean {
        return this._entries.some(entry => entry.direction === direction && entry.method === method);
    }

    private _stack(direction: Direction, message: AnyMessage): OutgoingMiddleware[] {
        const { method } = message;
        // Middleware on a core method is typed for one kind of message.
        if ('id' in message ? isSpecNotificationMethod(method) : isSpecRequestMethod(method)) return [];
        return this._entries.filter(entry => entry.direction === direction && entry.method === method).map(entry => entry.middleware);
    }

    // `deliver` runs before this returns or not at all, which keeps messages in order without a queue.
    async notify(
        direction: Direction,
        notification: JSONRPCNotification,
        authInfo: AuthInfo | undefined,
        deliver: (notification: JSONRPCNotification) => Promise<void> | undefined
    ): Promise<void> {
        const stack = this._stack(direction, notification);
        const ctx: NotificationContext = authInfo === undefined ? {} : { http: { authInfo } };
        const run = async (index: number, message: JSONRPCNotification): Promise<unknown> => {
            const middleware = stack[index];
            if (middleware === undefined) return deliver(message);
            const withParams = paramsReplacer(message);
            let forwarded: Promise<Result> | undefined;
            let late = false;
            // Yields an empty result, so middleware shared with requests can read it.
            const next = (changed: AnyMessage): Promise<Result> => {
                if (forwarded !== undefined) {
                    this._onerror(new Error(`Middleware called next() again for "${message.method}"; a notification is forwarded once`));
                    return forwarded;
                }
                if (late) {
                    this._onerror(
                        new Error(`Middleware dropped "${message.method}"; call next() before any await, so notifications stay in order`)
                    );
                    return Promise.resolve({});
                }
                forwarded = handled(run(index + 1, withParams(changed)).then(() => ({})));
                return forwarded;
            };
            try {
                // A failed delivery surfaces whether or not the middleware waited for it.
                return Promise.resolve(middleware(message, ctx, next)).then(() => forwarded);
            } finally {
                late = true;
            }
        };
        await run(0, notification);
    }

    // Hands a response to the middleware waiting for it; false when none is.
    claim(response: JSONRPCResponse): boolean {
        // `Protocol` matches ids as numbers, so "01" is request 1.
        const ids = [String(response.id), String(Number(response.id))];
        const resolve = ids.map(id => this._awaiting.get(id)).find(Boolean);
        if (resolve !== undefined) resolve(response);
        else if (ids.some(id => this._running.has(id)))
            this._onerror(new Error(`Received an unexpected response for request ${response.id}`));
        else return false;
        return true;
    }

    isRunning(id: RequestId): boolean {
        return this._running.has(String(id));
    }

    // Whether the response arrived and is still inside middleware.
    isHolding(id: RequestId): boolean {
        return this._held.has(String(id));
    }

    releaseHeld(): void {
        this._held.clear();
    }

    // The id of the request the peer has yet to answer for the call that started as `id`.
    awaitedId(id: RequestId): RequestId | undefined {
        return this._sentIds.get(String(id));
    }

    // `transport.send` with middleware around it: its answer goes to `onresponse`, and what it throws fails the send.
    send(
        transport: Pick<Transport, 'send'>,
        request: JSONRPCRequest,
        options: TransportSendOptions | undefined,
        { signal, codec, onresponse, cancel, nextId, headers }: PendingRequest
    ): Promise<void> {
        const stack = this._stack('outgoing', request);
        if (stack.length === 0) return transport.send(request, options);

        const { id, method } = request;
        const key = String(id);
        let sent = false;
        let failure: unknown;
        let finished = false;
        let response: JSONRPCResponse | undefined;
        let peerError: ProtocolError | undefined;
        const stopWaiting = (): RequestId | undefined => {
            const sentId = this._sentIds.get(key);
            this._sentIds.delete(key);
            this._awaiting.delete(String(sentId));
            return sentId;
        };
        // Everything goes at the abort, because a later probe reuses the id while this middleware may still be running.
        const release = () => {
            this._running.delete(key);
            this._held.delete(key);
            stopWaiting();
        };
        this._running.add(key);
        signal.addEventListener('abort', release, { once: true });
        const exchange = async (message: JSONRPCRequest): Promise<Result> => {
            signal.throwIfAborted();
            if (finished || this._sentIds.has(key)) {
                throw new Error(`useOutgoing: next() sends "${method}" one at a time, before the middleware returns`);
            }
            const sentId = sent ? nextId?.() : id;
            if (sentId === undefined) throw failure ?? new Error(`useOutgoing: next() sends "${method}" only once`);
            const sendOptions: TransportSendOptions = {
                ...options,
                ...(sent && { resumptionToken: undefined }),
                ...(headers && { headers: headers(message.params) }),
                onRequestStreamEnd:
                    options?.onRequestStreamEnd &&
                    (() => {
                        // A response that middleware still holds decides how the stream ended.
                        if (this._sentIds.has(key)) options.onRequestStreamEnd?.();
                    })
            };
            sent = true;
            this._held.delete(key);
            let onAbort!: () => void;
            try {
                response = await new Promise<JSONRPCResponse>((resolve, reject) => {
                    this._sentIds.set(key, sentId);
                    this._awaiting.set(String(sentId), received => {
                        stopWaiting();
                        this._held.add(key);
                        resolve(received);
                    });
                    onAbort = () => reject(signal.reason);
                    signal.addEventListener('abort', onAbort, { once: true });
                    transport.send({ ...message, id: sentId }, sendOptions).catch(reject);
                });
            } catch (error) {
                failure = error;
                throw error;
            } finally {
                signal.removeEventListener('abort', onAbort);
                if (!signal.aborted && this._sentIds.get(key) === sentId) stopWaiting();
            }
            if ('result' in response) return response.result;
            failure = peerError = ProtocolError.fromError(response.error.code, response.error.message, response.error.data);
            throw peerError;
        };
        const run = async (index: number, message: JSONRPCRequest): Promise<Result> => {
            const middleware = stack[index];
            if (middleware === undefined) return exchange(message);
            const withParams = paramsReplacer(message);
            let failures = 0;
            const rethrow = async (error: unknown): Promise<never> => {
                // A repeated failure yields first, so a retry loop can't starve the event loop.
                if (++failures > 1) await new Promise(resolve => setTimeout(resolve));
                throw error;
            };
            const result = await middleware(message, { signal }, changed => handled(run(index + 1, withParams(changed)).catch(rethrow)));
            if (typeof result === 'object' && result !== null) return result;
            throw new SdkError(SdkErrorCode.InvalidResult, `useOutgoing: middleware on "${method}" returned no result`);
        };
        const finish = () => {
            finished = true;
            this._held.delete(key);
            const sentId = stopWaiting();
            if (sentId !== undefined) cancel?.(sentId);
        };

        return run(0, request).then(
            result => {
                if (signal.aborted) return;
                finish();
                // A result built locally gets the fields the wire requires; a peer that left them out does not.
                const peerOmitted = response !== undefined && 'result' in response && !('resultType' in response.result);
                const encoded = 'resultType' in result || peerOmitted ? result : codec.encodeResult(method, result);
                this._running.delete(key);
                onresponse({ jsonrpc: '2.0', id, result: encoded });
            },
            error => {
                if (signal.aborted) return;
                finish();
                if (peerError === undefined || error !== peerError) throw error;
                this._running.delete(key);
                onresponse({ jsonrpc: '2.0', id, error: { code: peerError.code, message: peerError.message, data: peerError.data } });
            }
        );
    }
}
