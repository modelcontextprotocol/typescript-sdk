import { SdkError, SdkErrorCode } from '../errors/sdkErrors';
import type { AuthInfo, JSONRPCNotification, JSONRPCRequest, JSONRPCResponse, RequestId, Result } from '../types/index';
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

/**
 * Middleware around one request this side sends (see `Protocol.useOutgoing`).
 * `next` sends it, once, and yields the peer's unvalidated result. `ctx.signal`
 * aborts once the caller stops waiting, as on a cancellation, timeout or close.
 *
 * @experimental
 */
export type OutgoingMiddleware = (
    request: JSONRPCRequest,
    ctx: { readonly signal: AbortSignal },
    next: (request: JSONRPCRequest) => Promise<Result>
) => Result | Promise<Result>;

/**
 * Middleware around one notification (see `Protocol.useNotification`). Call
 * `next` before any `await` to forward it, or return without calling to drop it.
 *
 * @experimental
 */
export type NotificationMiddleware = (
    notification: JSONRPCNotification,
    ctx: {
        /** Whether this side is receiving or sending the notification. */
        readonly direction: 'incoming' | 'outgoing';
        /** The caller that sent the notification, or whose request it is sent for with `ctx.mcpReq.notify`. */
        readonly authInfo?: AuthInfo;
    },
    next: (notification: JSONRPCNotification) => Promise<void>
) => void | Promise<void>;

interface PendingRequest {
    signal: AbortSignal;
    codec: WireCodec;
    onresponse: (response: JSONRPCResponse) => void;
    // Tells the peer to stop when middleware finishes without waiting for the response.
    cancel?: () => void;
}

type Kinds = { useOutgoing: OutgoingMiddleware; useNotification: NotificationMiddleware };

const SDK_META_KEYS = new Set([
    PROTOCOL_VERSION_META_KEY,
    CLIENT_INFO_META_KEY,
    CLIENT_CAPABILITIES_META_KEY,
    SUBSCRIPTION_ID_META_KEY,
    'progressToken'
]);

// Middleware replaces only the params, and the `_meta` keys the SDK routes by come back if it drops them.
function paramsReplacer<T extends JSONRPCRequest | JSONRPCNotification>(message: T): (changed: T) => T {
    const { params: original, ...envelope } = message;
    const kept = Object.entries(original?._meta ?? {}).filter(([key]) => SDK_META_KEYS.has(key));
    return ({ params }) => {
        for (const [key, value] of kept) {
            if (params?._meta?.[key] === undefined) params = { ...params, _meta: { ...params?._meta, [key]: value } };
        }
        return { ...envelope, ...(params && { params }) } as T;
    };
}

// Keeps a `next` that middleware never awaits from becoming an unhandled rejection.
function handled<T>(promise: Promise<T>): Promise<T> {
    promise.catch(() => {});
    return promise;
}

// The `useOutgoing` and `useNotification` middleware of one client or server; package-internal.
export class WireMiddleware {
    private _entries: Array<{ kind: keyof Kinds; method: string; middleware: unknown; owner: 'extension' | 'app' }> = [];
    private readonly _awaiting = new Map<string, (response: JSONRPCResponse) => void>();
    private readonly _held = new Set<string>();

    constructor(private readonly _onerror: (error: Error) => void) {}

    add<K extends keyof Kinds>(kind: K, method: string, middleware: Kinds[K], owner: 'extension' | 'app'): () => void {
        if (typeof middleware !== 'function') throw new TypeError(`${kind}: middleware is required`);
        if (kind === 'useOutgoing' && isSpecNotificationMethod(method)) {
            throw new TypeError(`useOutgoing: "${method}" is a notification; wrap it with useNotification()`);
        }
        if (kind === 'useNotification' && isSpecRequestMethod(method)) {
            throw new TypeError(`useNotification: "${method}" is a request; wrap it with use() or useOutgoing()`);
        }
        const entry = { kind, method, middleware, owner };
        const index = owner === 'app' ? this._entries.length : this._entries.filter(other => other.owner === 'extension').length;
        this._entries.splice(index, 0, entry);
        return () => {
            this._entries = this._entries.filter(other => other !== entry);
        };
    }

    has(kind: keyof Kinds, method: string): boolean {
        return this._entries.some(entry => entry.kind === kind && entry.method === method);
    }

    private _stack<K extends keyof Kinds>(kind: K, method: string): Kinds[K][] {
        return this._entries.filter(entry => entry.kind === kind && entry.method === method).map(entry => entry.middleware as Kinds[K]);
    }

    // `deliver` runs before this returns or not at all, which keeps messages in order without a queue.
    notify(
        notification: JSONRPCNotification,
        ctx: Parameters<NotificationMiddleware>[1],
        deliver: (notification: JSONRPCNotification) => Promise<void> | undefined
    ): Promise<void> {
        const stack = this._stack('useNotification', notification.method);
        const run = async (index: number, message: JSONRPCNotification): Promise<void> => {
            const middleware = stack[index];
            if (middleware === undefined) return deliver(message);
            const withParams = paramsReplacer(message);
            const forwarded: Promise<void>[] = [];
            let late = false;
            const next = (changed: JSONRPCNotification): Promise<void> => {
                if (late) {
                    this._onerror(
                        new Error(`useNotification: dropped "${message.method}"; call next() before any await, so it stays in order`)
                    );
                    return Promise.resolve();
                }
                const promise = handled(run(index + 1, withParams(changed)));
                forwarded.push(promise);
                return promise;
            };
            try {
                return middleware(message, ctx, next) ?? Promise.all(forwarded).then(() => {});
            } finally {
                late = true;
            }
        };
        return run(0, notification);
    }

    // Hands a response to the middleware waiting for it; false when none is.
    claim(response: JSONRPCResponse): boolean {
        const id = String(response.id);
        const resolve = this._awaiting.get(id);
        if (resolve === undefined) return false;
        this._awaiting.delete(id);
        resolve(response);
        return true;
    }

    // Whether the response arrived and is still inside middleware.
    isHolding(id: RequestId): boolean {
        return this._held.has(String(id));
    }

    releaseHeld(): void {
        this._held.clear();
    }

    isAwaiting(id: RequestId): boolean {
        return this._awaiting.has(String(id));
    }

    // `transport.send` with middleware around it: its answer goes to `onresponse`, and what it throws fails the send.
    send(
        transport: Pick<Transport, 'send'>,
        request: JSONRPCRequest,
        options: TransportSendOptions | undefined,
        { signal, codec, onresponse, cancel }: PendingRequest
    ): Promise<void> {
        const stack = this._stack('useOutgoing', request.method);
        if (stack.length === 0) return transport.send(request, options);

        const { id, method } = request;
        let spent = false;
        let response: JSONRPCResponse | undefined;
        let peerError: ProtocolError | undefined;
        const exchange = async (message: JSONRPCRequest): Promise<Result> => {
            signal.throwIfAborted();
            if (spent) throw new Error(`useOutgoing: next() sends "${request.method}" once, before the middleware returns`);
            spent = true;
            const onRequestStreamEnd =
                options?.onRequestStreamEnd &&
                (() => {
                    // A response that middleware still holds decides how the stream ended.
                    if (this.isAwaiting(id)) options.onRequestStreamEnd?.();
                });
            try {
                response = await new Promise<JSONRPCResponse>((resolve, reject) => {
                    this._awaiting.set(String(id), received => {
                        this._held.add(String(id));
                        resolve(received);
                    });
                    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
                    transport.send(message, { ...options, onRequestStreamEnd }).catch(reject);
                });
            } finally {
                this._awaiting.delete(String(id));
            }
            if ('result' in response) return response.result;
            peerError = ProtocolError.fromError(response.error.code, response.error.message, response.error.data);
            throw peerError;
        };
        const run = async (index: number, message: JSONRPCRequest): Promise<Result> => {
            const middleware = stack[index];
            if (middleware === undefined) return exchange(message);
            const withParams = paramsReplacer(message);
            return middleware(message, { signal }, changed => handled(run(index + 1, withParams(changed))));
        };
        const finish = () => {
            spent = true;
            this._held.delete(String(id));
            if (this._awaiting.delete(String(id)) && !signal.aborted) cancel?.();
        };

        return run(0, request).then(
            result => {
                finish();
                if (signal.aborted) return;
                if (typeof result !== 'object' || result === null) {
                    throw new SdkError(SdkErrorCode.InvalidResult, `useOutgoing: middleware on "${method}" returned no result`);
                }
                // A result built locally gets the fields the wire requires; a peer that left them out does not.
                const peerOmitted = response !== undefined && 'result' in response && !('resultType' in response.result);
                const encoded = 'resultType' in result || peerOmitted ? result : codec.encodeResult(method, result);
                onresponse({ jsonrpc: '2.0', id, result: encoded });
            },
            error => {
                finish();
                if (signal.aborted) return;
                if (peerError === undefined || error !== peerError) throw error;
                onresponse({ jsonrpc: '2.0', id, error: { code: peerError.code, message: peerError.message, data: peerError.data } });
            }
        );
    }
}
