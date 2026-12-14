import { SdkError, SdkErrorCode } from '../errors/sdkErrors';
import type { AuthInfo, Notification, Request, Result } from '../types/index';
import { isSpecNotificationMethod, isSpecRequestMethod } from '../wire/codec';

/**
 * Middleware around a request this side sends (see `Protocol.useOutgoing`).
 * `ctx.signal` aborts when the request is cancelled or has ended.
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export type OutgoingRequestMiddleware = (
    request: Request,
    ctx: { signal: AbortSignal },
    next: (request: Request) => Promise<Result>
) => Result | Promise<Result>;

/**
 * What {@linkcode NotificationMiddleware} knows about a notification.
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export interface NotificationMiddlewareContext {
    direction: 'incoming' | 'outgoing';
    sessionId?: string;
    /** Set for a notification received with a validated access token. */
    authInfo?: AuthInfo;
}

/**
 * Middleware around a notification this side sends or receives (see `Protocol.useNotification`).
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export type NotificationMiddleware = (
    notification: Notification,
    ctx: NotificationMiddlewareContext,
    next: (notification: Notification) => Promise<void>
) => void | Promise<void>;

type Owner = 'extension' | 'application';

class Stack<M> {
    private _entries: Array<{ owner: Owner; method: string; middleware: M }> = [];

    add(owner: Owner, method: string, middleware: M): () => void {
        if (typeof middleware !== 'function') throw new TypeError('middleware is required');
        const entry = { owner, method, middleware };
        const firstOfApplication = owner === 'extension' ? this._entries.findIndex(other => other.owner === 'application') : -1;
        this._entries.splice(firstOfApplication === -1 ? this._entries.length : firstOfApplication, 0, entry);
        return () => {
            this._entries = this._entries.filter(other => other !== entry);
        };
    }

    has(method: string): boolean {
        return this._entries.some(entry => entry.method === method);
    }

    for(method: string): M[] {
        return this._entries.filter(entry => entry.method === method).map(entry => entry.middleware);
    }
}

// Middleware replaces the params only: the SDK owns the method and the rest of the envelope.
function message(method: string, params: Request['params']): Request {
    if (params === undefined) return { method };
    return { method, params: { ...params, ...(params._meta !== undefined && { _meta: { ...params._meta } }) } };
}

function abortError(reason: unknown): SdkError {
    return reason instanceof SdkError ? reason : new SdkError(SdkErrorCode.RequestTimeout, String(reason));
}

/** One server's or client's outgoing-request and notification middleware; package-internal. */
export class MessageMiddleware {
    private _outgoing = new Stack<OutgoingRequestMiddleware>();
    private _notification = new Stack<NotificationMiddleware>();
    private _inFlight = new Set<AbortController>();

    useOutgoing(owner: Owner, method: string, middleware: OutgoingRequestMiddleware): () => void {
        if (isSpecNotificationMethod(method))
            throw new TypeError(`useOutgoing: "${method}" is a notification; wrap it with useNotification()`);
        return this._outgoing.add(owner, method, middleware);
    }

    useNotification(owner: Owner, method: string, middleware: NotificationMiddleware): () => void {
        if (isSpecRequestMethod(method))
            throw new TypeError(`useNotification: "${method}" is a request; wrap it with use() or useOutgoing()`);
        return this._notification.add(owner, method, middleware);
    }

    wrapsOutgoing(method: string): boolean {
        return this._outgoing.has(method);
    }

    wrapsNotification(method: string): boolean {
        return this._notification.has(method);
    }

    /** Runs `request` through its middleware; `send` is called once per innermost `next`. */
    async outgoing(
        request: Request,
        callerSignal: AbortSignal | undefined,
        send: (request: Request, signal: AbortSignal) => Promise<Result>
    ): Promise<Result> {
        if (callerSignal?.aborted) throw abortError(callerSignal.reason);
        const { method } = request;
        const layers = this._outgoing.for(method);
        const controller = new AbortController();
        const { signal } = controller;
        const onCallerAbort = () => controller.abort(callerSignal?.reason);
        callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
        this._inFlight.add(controller);

        const run = async (depth: number, { params }: Request): Promise<Result> => {
            if (signal.aborted) throw abortError(signal.reason);
            const layer = layers[depth];
            if (layer === undefined) return send(message(method, params), signal);
            return layer(message(method, params), { signal }, next => {
                const pending = run(depth + 1, next);
                // A layer may abandon `next`, which is then cancelled below.
                pending.catch(() => {});
                return pending;
            });
        };
        try {
            return await new Promise<Result>((resolve, reject) => {
                // Cancellation reaches the caller at once, even while a layer is busy.
                signal.addEventListener('abort', () => reject(abortError(signal.reason)), { once: true });
                run(0, request).then(resolve, reject);
            });
        } finally {
            callerSignal?.removeEventListener('abort', onCallerAbort);
            this._inFlight.delete(controller);
            controller.abort('Middleware has finished with this request');
        }
    }

    /** Runs `notification` through its middleware; `deliver` is called synchronously or not at all, which keeps delivery order. */
    notification(
        notification: Notification,
        ctx: NotificationMiddlewareContext,
        deliver: (notification: Notification) => void | Promise<void>
    ): Promise<void> {
        const { method } = notification;
        const layers = this._notification.for(method);
        const run = async (depth: number, { params }: Notification): Promise<void> => {
            const layer = layers[depth];
            if (layer === undefined) return deliver(message(method, params));
            let inOrder = true;
            let forwarded: Promise<void> | undefined;
            let outcome: void | Promise<void>;
            try {
                outcome = layer(message(method, params), ctx, next => {
                    forwarded = inOrder
                        ? run(depth + 1, next)
                        : Promise.reject(
                              new Error(`Middleware on "${method}" must call next() before it awaits anything, to keep delivery order`)
                          );
                    // A layer may ignore what `next` returns.
                    forwarded.catch(() => {});
                    return forwarded;
                });
            } finally {
                inOrder = false;
            }
            return outcome ?? forwarded;
        };
        return run(0, notification);
    }

    abortOutgoing(reason: Error): void {
        for (const controller of this._inFlight) controller.abort(reason);
    }
}
