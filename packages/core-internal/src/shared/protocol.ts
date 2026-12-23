import { SdkError, SdkErrorCode } from '../errors/sdkErrors';
import type {
    AuthInfo,
    CancelledNotification,
    ClientCapabilities,
    CreateMessageRequest,
    CreateMessageResult,
    CreateMessageResultWithTools,
    ElicitRequestFormParams,
    ElicitRequestURLParams,
    ElicitResult,
    HandlerResultTypeMap,
    Implementation,
    JSONRPCErrorResponse,
    JSONRPCNotification,
    JSONRPCRequest,
    JSONRPCResponse,
    JSONRPCResultResponse,
    LoggingLevel,
    MessageExtraInfo,
    Notification,
    NotificationMethod,
    NotificationTypeMap,
    Progress,
    ProgressNotification,
    Request,
    RequestId,
    RequestMeta,
    RequestMetaEnvelope,
    RequestMethod,
    RequestTypeMap,
    Result,
    ResultTypeMap,
    ServerCapabilities
} from '../types/index';
import {
    CLIENT_CAPABILITIES_META_KEY,
    CLIENT_INFO_META_KEY,
    isJSONRPCErrorResponse,
    isJSONRPCNotification,
    isJSONRPCRequest,
    isJSONRPCResultResponse,
    LOG_LEVEL_META_KEY,
    PROTOCOL_VERSION_META_KEY,
    ProtocolError,
    ProtocolErrorCode,
    SUPPORTED_PROTOCOL_VERSIONS
} from '../types/index';
import type { StandardSchemaV1 } from '../util/standardSchema';
import { isStandardSchema, validateStandardSchema } from '../util/standardSchema';
import { bootstrapOutboundCodec } from '../wire/bootstrap';
import type { LiftedWireMaterial, WireCodec } from '../wire/codec';
import {
    classifiedWireEra,
    codecForVersion,
    isExtensionReusedRequestMethod,
    isSpecNotificationMethod,
    isSpecRequestMethod,
    MODERN_WIRE_REVISION
} from '../wire/codec';
import type { MiddlewareHook } from './extensions';
import { assertExtensionRequirements, extensionStateOf } from './extensions';
import { manualInputRequiredValue, partitionInputResponses } from './inputRequiredEngine';
import type { GuardedScope, ProtocolInstrumentation } from './instrumentation';
import { outcomeForAbort, outcomeForError, runInScope, startScope, traceContextCarrier } from './instrumentation';
import type { Transport, TransportSendOptions } from './transport';
import type { IncomingMiddleware, MiddlewareMethod, OutgoingMiddleware, OutgoingRequestMiddleware, PendingRequest } from './wireMiddleware';
import { handled, middlewareErrors, WireMiddleware } from './wireMiddleware';

/**
 * Callback for progress notifications.
 */
export type ProgressCallback = (progress: Progress) => void;

/**
 * Additional initialization options.
 */
export type ProtocolOptions = {
    /**
     * Protocol versions supported. The legacy `initialize` handshake offers and
     * falls back to the first 2025-era entry in the list (the client sends it,
     * the server counter-offers it); 2026-era entries are only ever selected via
     * `server/discover`. Passed to transport during {@linkcode Protocol.connect | connect()}.
     *
     * @default {@linkcode SUPPORTED_PROTOCOL_VERSIONS}
     */
    supportedProtocolVersions?: string[];

    /**
     * Whether to restrict emitted requests to only those that the remote side has indicated that they can handle, through their advertised capabilities.
     *
     * Note that this DOES NOT affect checking of _local_ side capabilities, as it is considered a logic error to mis-specify those.
     *
     * Currently this defaults to `false`, for backwards compatibility with SDK versions that did not advertise capabilities correctly. In future, this will default to `true`.
     */
    enforceStrictCapabilities?: boolean;
    /**
     * An array of notification method names that should be automatically debounced.
     * Any notifications with a method in this list will be coalesced if they
     * occur in the same tick of the event loop.
     * e.g., `['notifications/tools/list_changed']`
     */
    debouncedNotificationMethods?: string[];

    /**
     * Set to `true` to record MCP spans and metrics for this instance through the global OpenTelemetry API, and to add
     * trace context to its outgoing `params._meta`. Nothing is recorded until the application registers an OpenTelemetry SDK.
     *
     * @default false
     */
    openTelemetry?: boolean;
};

/**
 * The default request timeout, in milliseconds.
 */
export const DEFAULT_REQUEST_TIMEOUT_MSEC = 60_000;

/**
 * Options that can be given per request.
 */
export type RequestOptions = {
    /**
     * If set, requests progress notifications from the remote end (if supported). When progress notifications are received, this callback will be invoked.
     */
    onprogress?: ProgressCallback;

    /**
     * Can be used to cancel an in-flight request. This will cause an `AbortError` to be raised from {@linkcode Protocol.request | request()}.
     */
    signal?: AbortSignal;

    /**
     * A timeout (in milliseconds) for this request. If exceeded, an {@linkcode SdkError} with code {@linkcode SdkErrorCode.RequestTimeout} will be raised from {@linkcode Protocol.request | request()}.
     *
     * If not specified, {@linkcode DEFAULT_REQUEST_TIMEOUT_MSEC} will be used as the timeout.
     */
    timeout?: number;

    /**
     * If `true`, receiving a progress notification will reset the request timeout.
     * This is useful for long-running operations that send periodic progress updates.
     * Default: `false`
     */
    resetTimeoutOnProgress?: boolean;

    /**
     * Maximum total time (in milliseconds) to wait for a response.
     * If exceeded, an {@linkcode SdkError} with code {@linkcode SdkErrorCode.RequestTimeout} will be raised, regardless of progress notifications.
     * If not specified, there is no maximum total timeout.
     *
     * For multi-round-trip requests fulfilled by the auto-fulfilment driver
     * (protocol revision 2026-07-28), the budget bounds the WHOLE flow: every
     * retry leg is given only the time remaining.
     */
    maxTotalTimeout?: number;

    /**
     * Manual multi-round-trip mode for this call (protocol revision
     * 2026-07-28): when the response is an `input_required` result, hand it
     * back to the caller instead of auto-fulfilling it (or raising a typed
     * error). The resolved value is the neutral input-required shape
     * (`resultType: 'input_required'`, `inputRequests?`, `requestState?`);
     * wrap the result schema with `withInputRequired()` on the explicit
     * schema path to type both outcomes. The caller is then responsible for
     * gathering the requested input and retrying the original request with
     * `inputResponses` / `requestState` params and a fresh request.
     *
     * Default: `false`.
     */
    allowInputRequired?: boolean;
} & TransportSendOptions;

/**
 * Flow context handed to {@linkcode Protocol._resolveNonCompleteResult}: the
 * originating request, its options, the wire codec that decoded the response,
 * the timestamp the originating leg was issued at (for whole-flow timeout
 * accounting), and a `retry` closure that re-enters the request funnel with
 * fresh params on a fresh request id.
 */
export interface NonCompleteResultFlow<T extends StandardSchemaV1 = StandardSchemaV1> {
    codec: WireCodec;
    request: Request;
    resultSchema: T;
    options: RequestOptions | undefined;
    flowStartedAt: number;
    /** Re-issue the originating request with the given params and per-leg options. */
    retry(params: Record<string, unknown> | undefined, legOptions: RequestOptions): Promise<unknown>;
}

/**
 * Options that can be given per notification.
 */
export type NotificationOptions = {
    /**
     * May be used to indicate to the transport which incoming request to associate this outgoing notification with.
     */
    relatedRequestId?: RequestId;
};

/**
 * The reserved per-request `_meta` envelope keys (protocol revision
 * 2026-07-28). The protocol layer lifts these out of inbound `_meta` before
 * handlers run and surfaces them at `ctx.mcpReq.envelope` — they are
 * wire-level bookkeeping, not handler material.
 */
const RESERVED_ENVELOPE_META_KEYS: readonly string[] = [
    PROTOCOL_VERSION_META_KEY,
    CLIENT_INFO_META_KEY,
    CLIENT_CAPABILITIES_META_KEY,
    LOG_LEVEL_META_KEY
];

/**
 * Top-level params members carrying multi-round-trip driver material
 * (protocol revision 2026-07-28). The spec reserves these names on
 * client-initiated REQUESTS only — notification params keep them untouched
 * (a vendor notification may legitimately use the same names).
 */
const RETRY_PARAMS_KEYS = ['inputResponses', 'requestState'] as const;

// The no-handler MethodNotFound raised under middleware, and the responses carrying it.
const noHandlerErrors = new WeakSet<object>();
const noHandlerResponses = new WeakSet<object>();

/** Whether `message` answers a method with no handler that middleware passed through; package-internal. */
export function isNoHandlerResponse(message: object): boolean {
    return noHandlerResponses.has(message);
}

let addExtensionMiddleware: <ContextT extends BaseContext>(
    protocol: Protocol<ContextT>,
    method: string,
    middleware: RequestMiddleware<ContextT>
) => void;

/** `ctx.use`: middleware in the extension tier, outside middleware the application adds with `use()`; package-internal. */
export function useAsExtension<ContextT extends BaseContext>(
    protocol: Protocol<ContextT>,
    method: string,
    middleware: RequestMiddleware<ContextT>
): void {
    addExtensionMiddleware(protocol, method, middleware);
}

type Dispatch<ContextT> = (request: JSONRPCRequest, ctx: ContextT) => Promise<Result>;

/** Sees a received request before its middleware does, and returns what the innermost `next` calls in place of `handler`. */
export type MiddlewareExit<ContextT> = (
    request: JSONRPCRequest,
    ctx: ContextT,
    handler: Dispatch<ContextT>,
    rawRequest: JSONRPCRequest
) => Dispatch<ContextT>;

const middlewareExits = new WeakMap<object, unknown>();

/** Sets the {@linkcode MiddlewareExit} of `protocol`; package-internal. */
export function setMiddlewareExit<ContextT extends BaseContext>(protocol: Protocol<ContextT>, exit: MiddlewareExit<ContextT>): void {
    middlewareExits.set(protocol, exit);
}

/**
 * Request middleware (see `Protocol.use`): receives the JSON-RPC request,
 * with wire-only material lifted onto `ctx.mcpReq` and params not yet
 * validated, the context, and `next` — the handler it wraps — and returns
 * the result that goes on the wire.
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 */
export type RequestMiddleware<ContextT> = (
    request: JSONRPCRequest,
    ctx: ContextT,
    next: (request: JSONRPCRequest, ctx: ContextT) => Promise<Result>
) => Result | Promise<Result>;

// Keys the option that derives headers from the params as middleware left them; package-internal.
export const PARAM_HEADERS = Symbol('paramHeaders');
export type MirroredRequestOptions = RequestOptions & { [PARAM_HEADERS]?: (params: Request['params']) => Record<string, string> };

/**
 * Lift wire-only material out of an inbound message so handlers see exactly
 * the 2025-era shape, and surface it for the protocol layer (requests: via
 * `ctx.mcpReq`). What counts as wire-only depends on the message kind: the
 * reserved envelope `_meta` keys are reserved on every message, while the
 * multi-round-trip retry fields (`inputResponses`/`requestState`) are
 * reserved on client-initiated requests only — so notifications get only the
 * envelope lift, and their top-level params stay untouched. Messages without
 * wire-only material are returned unchanged (same reference).
 */
function liftWireOnlyMaterial<T extends JSONRPCRequest | JSONRPCNotification>(
    message: T,
    kind: 'request' | 'notification'
): { message: T; lifted: LiftedWireMaterial } {
    const params = (message as { params?: unknown }).params;
    if (!isPlainObject(params)) return { message, lifted: {} };

    const meta = params._meta;
    const envelopeKeys = isPlainObject(meta) ? RESERVED_ENVELOPE_META_KEYS.filter(key => key in meta) : [];
    const retryKeys = kind === 'request' ? RETRY_PARAMS_KEYS.filter(key => key in params) : [];
    if (envelopeKeys.length === 0 && retryKeys.length === 0) return { message, lifted: {} };

    const lifted: LiftedWireMaterial = {};
    const nextParams: Record<string, unknown> = { ...params };

    if (envelopeKeys.length > 0 && isPlainObject(meta)) {
        const envelope: Record<string, unknown> = {};
        const nextMeta: Record<string, unknown> = { ...meta };
        for (const key of envelopeKeys) {
            envelope[key] = meta[key];
            delete nextMeta[key];
        }
        // Surfaced as received; validation/enforcement is the dispatch-time
        // classifier's job, not the lift's.
        lifted.envelope = envelope as Partial<RequestMetaEnvelope>;
        if (Object.keys(nextMeta).length > 0) {
            nextParams._meta = nextMeta;
        } else {
            delete nextParams._meta;
        }
    }

    for (const key of retryKeys) {
        // Driver material reaches the protocol layer un-deleted, verbatim.
        if (key === 'inputResponses') lifted.inputResponses = nextParams[key] as Record<string, unknown>;
        if (key === 'requestState') lifted.requestState = nextParams[key] as string;
        delete nextParams[key];
    }

    return { message: { ...message, params: nextParams } as T, lifted };
}

/**
 * Standard Schema adapter over the era codec's `validateResult` function (the
 * function-only WireCodec contract exposes no schema objects). Used by the
 * spec-method `request()` overload so the request funnel keeps a single
 * `StandardSchemaV1`-shaped validation seam for both spec and explicit-schema
 * paths.
 *
 * Returns `undefined` when the method has no result entry on this era's
 * registry — the caller maps that to the synchronous "pass a result schema"
 * TypeError, exactly matching the pre-function-only behavior the
 * typedMapAlignment suite pins (the result map deliberately excludes the
 * `tasks/*` methods, so the spec-method overload refuses them up front).
 */
function codecResultValidator(codec: WireCodec, method: string): StandardSchemaV1 | undefined {
    // Probe for result-registry membership through the function-only
    // contract: a `not-in-era` outcome means no result entry for this method
    // (the probe value is irrelevant — every spec result schema rejects
    // `undefined`, so a method with an entry returns `invalid`, never
    // `not-in-era`).
    const probe = codec.validateResult(method, undefined);
    if (!probe.ok && probe.reason === 'not-in-era') return undefined;
    return {
        '~standard': {
            version: 1,
            vendor: 'mcp-wire-codec',
            validate(value: unknown): StandardSchemaV1.Result<unknown> {
                const outcome = codec.validateResult(method, value);
                if (outcome.ok) return { value: outcome.value };
                return { issues: [{ message: outcome.reason === 'invalid' ? outcome.message : `not-in-era: ${method}` }] };
            }
        }
    };
}

/**
 * The type of `ctx.mcpReq.requestState`. The type parameter is
 * caller-asserted (no validation, like the two-argument `acceptedContent<T>`)
 * — pair with `createRequestStateCodec<T>` so the claim is backed by the
 * codec's verification.
 */
export type RequestStateAccessor = <T = unknown>() => T | undefined;

/**
 * Builds the `ctx.mcpReq.requestState` accessor for a resolved value. The
 * `as T` below is the one place {@linkcode RequestStateAccessor}'s
 * caller-asserted typing is implemented — no implementation can produce an
 * arbitrary `T` from a runtime value honestly.
 */
export function requestStateAccessor(value: unknown): RequestStateAccessor {
    return <T>(): T | undefined => value as T | undefined;
}

/** Shared no-state accessor: the common case allocates nothing per request. */
const NO_REQUEST_STATE = requestStateAccessor(undefined);

/**
 * Returns a context whose `requestState` accessor reads the given value —
 * how the server seam hands a verify hook's decoded payload (or the legacy
 * shim's per-round echo) to the handler without mutating the original
 * context.
 */
export function withRequestStateValue<ContextT extends BaseContext>(ctx: ContextT, value: unknown): ContextT {
    return {
        ...ctx,
        mcpReq: {
            ...ctx.mcpReq,
            requestState: requestStateAccessor(value)
        }
    };
}

/**
 * Base context provided to all request handlers.
 */
export type BaseContext = {
    /**
     * The session ID from the transport, if available.
     */
    sessionId?: string;

    /**
     * Information about the MCP request being handled.
     */
    mcpReq: {
        /**
         * The JSON-RPC ID of the request being handled.
         */
        id: RequestId;

        /**
         * The method name of the request (e.g., 'tools/call', 'ping').
         */
        method: string;

        /**
         * Metadata from the original request, with the reserved
         * `io.modelcontextprotocol/*` envelope keys already lifted out
         * (readable via `ctx.mcpReq.envelope`).
         */
        _meta?: RequestMeta;

        /**
         * The per-request `_meta` envelope (protocol revision 2026-07-28):
         * the reserved `io.modelcontextprotocol/*` keys carried by the
         * request, lifted out of the `_meta` the handler sees. Surfaced as
         * received — `Partial` because only the keys the request actually
         * carried are present (envelope requiredness is enforced per request
         * at dispatch time, not by the lift); only present at all when the
         * request carried envelope keys.
         */
        envelope?: Partial<RequestMetaEnvelope>;

        /**
         * Multi-round-trip input responses carried by a retried request
         * (protocol revision 2026-07-28), lifted out of the params the
         * handler sees. Entries are the BARE response objects keyed by the
         * identifiers the server assigned in `inputRequests`; entries that do
         * not look like bare responses (e.g. a `{method, result}` wrapper)
         * are dropped and their keys recorded in `droppedInputResponseKeys`.
         *
         * The values arrive from the client and are NOT validated by the SDK
         * — treat them as untrusted input.
         */
        inputResponses?: Record<string, unknown>;

        /**
         * Keys of `inputResponses` entries the SDK dropped because they were
         * not bare response objects (for example the wrapped `{method,
         * result}` shape some peers emit). Surfaced so a handler can re-issue
         * the corresponding input request rather than hard-fail.
         */
        droppedInputResponseKeys?: string[];

        /**
         * Reads the multi-round-trip request state for the current round:
         * the value the configured `ServerOptions.requestState.verify` hook
         * resolved with (e.g. `createRequestStateCodec.verify`'s decoded
         * payload — `mint<T>`/`requestState<T>()` are the typed pair), the
         * raw wire string when no hook is configured, or `undefined` when
         * the round carried no state. The type parameter is a compile-time
         * cast only.
         *
         * SECURITY: `requestState` round-trips through the client and MUST
         * be treated as attacker-controlled input. The SDK applies no
         * integrity protection by default — servers whose state influences
         * authorization or business logic MUST integrity-protect it and
         * verify via the `requestState.verify` hook (spec:
         * basic/patterns/mrtr, server requirements 4–5).
         */
        requestState: RequestStateAccessor;

        /**
         * An abort signal used to communicate if the request was cancelled from the sender's side.
         */
        signal: AbortSignal;

        /**
         * Sends a request that relates to the current request being handled.
         *
         * This is used by certain transports to correctly associate related messages.
         *
         * For spec methods the result type is inferred from the method name.
         * For custom (non-spec) methods, pass a result schema as the second argument.
         */
        send: {
            <M extends RequestMethod>(
                request: { method: M; params?: Record<string, unknown> },
                options?: RequestOptions
            ): Promise<ResultTypeMap[M]>;
            <T extends StandardSchemaV1>(
                request: Request,
                resultSchema: T,
                options?: RequestOptions
            ): Promise<StandardSchemaV1.InferOutput<T>>;
        };

        /**
         * Sends a notification that relates to the current request being handled.
         *
         * This is used by certain transports to correctly associate related messages.
         */
        notify: (notification: Notification) => Promise<void>;
    };

    /**
     * HTTP transport information, only available when using an HTTP-based transport.
     */
    http?: {
        /**
         * Information about a validated access token, provided to request handlers.
         */
        authInfo?: AuthInfo;
    };
};

/**
 * Context provided to server-side request handlers, extending {@linkcode BaseContext} with server-specific fields.
 */
export type ServerContext = BaseContext & {
    mcpReq: {
        /**
         * Send a log message notification to the client.
         * Respects the client's log level filter set via logging/setLevel.
         *
         * @deprecated Deprecated as of protocol version 2026-07-28 (SEP-2577).
         * Remains functional during the deprecation window (at least twelve months).
         * Migrate to stderr logging (STDIO servers) or OpenTelemetry.
         */
        log: (level: LoggingLevel, data: unknown, logger?: string) => Promise<void>;

        /**
         * Send an elicitation request to the client, requesting user input.
         *
         * @deprecated Throws on a 2026-07-28-era request — return `inputRequired(...)`
         * (multi-round-trip) from the handler instead. The 2025 push-style server-to-client request model is
         * replaced by input_required results in the 2026-07-28 protocol. If your factory serves
         * both eras, this only works on the legacy path.
         */
        elicitInput: (params: ElicitRequestFormParams | ElicitRequestURLParams, options?: RequestOptions) => Promise<ElicitResult>;

        /**
         * Request LLM sampling from the client.
         *
         * @deprecated Deprecated as of protocol version 2026-07-28 (SEP-2577).
         * Throws on a 2026-07-28-era request — return `inputRequired(...)` (multi-round-trip)
         * from the handler instead, or migrate to calling LLM provider APIs directly. The 2025 push-style
         * server-to-client request model is replaced by input_required results in the 2026-07-28
         * protocol. If your factory serves both eras, this only works on the legacy path.
         */
        requestSampling: (
            params: CreateMessageRequest['params'],
            options?: RequestOptions
        ) => Promise<CreateMessageResult | CreateMessageResultWithTools>;
    };

    http?: {
        /**
         * The original HTTP request.
         */
        req?: globalThis.Request;

        /**
         * Closes the SSE stream for this request, triggering client reconnection.
         * Only available when using a StreamableHTTPServerTransport with eventStore configured.
         */
        closeSSE?: () => void;

        /**
         * Closes the standalone GET SSE stream, triggering client reconnection.
         * Only available when using a StreamableHTTPServerTransport with eventStore configured.
         */
        closeStandaloneSSE?: () => void;
    };
};

/**
 * Context provided to client-side request handlers.
 */
export type ClientContext = BaseContext;

/**
 * Information about a request's timeout state
 */
type TimeoutInfo = {
    timeoutId: ReturnType<typeof setTimeout>;
    startTime: number;
    timeout: number;
    maxTotalTimeout?: number;
    resetTimeoutOnProgress: boolean;
    onTimeout: () => void;
};

/*
 * Package-internal write access to Protocol's negotiated-protocol-version state.
 *
 * The negotiated version is a protected field on Protocol that the role classes
 * (Client/Server) assign directly. Tests and the modern-era server entry still
 * need to set it from outside the class hierarchy, so Protocol's static
 * initializer hands this module-scoped closure privileged access and
 * `setNegotiatedProtocolVersion` re-exports it on the core INTERNAL barrel
 * only — deliberately not public API.
 */
let writeNegotiatedProtocolVersion: <ContextT extends BaseContext>(instance: Protocol<ContextT>, version: string | undefined) => void;

/**
 * Package-internal write channel for a {@linkcode Protocol} instance's
 * negotiated protocol version, for callers outside the class hierarchy:
 * tests and the (future) modern-era server entry that marks a factory
 * instance modern at binding time. Exported on the core internal barrel
 * only — never public API.
 */
export function setNegotiatedProtocolVersion<ContextT extends BaseContext>(
    instance: Protocol<ContextT>,
    version: string | undefined
): void {
    writeNegotiatedProtocolVersion(instance, version);
}

let writeInstrumentation: <ContextT extends BaseContext>(instance: Protocol<ContextT>, instrumentation: ProtocolInstrumentation) => void;

// Package-internal: `Client` and `Server` attach OpenTelemetry through this. Not public API.
export function setProtocolInstrumentation<ContextT extends BaseContext>(
    instance: Protocol<ContextT>,
    instrumentation: ProtocolInstrumentation
): void {
    writeInstrumentation(instance, instrumentation);
}

/**
 * Implements MCP protocol framing on top of a pluggable transport, including
 * features like request/response linking, notifications, and progress.
 *
 * `Protocol` is abstract; `Client` and `Server` are the concrete role-specific
 * implementations most code should use.
 */
export abstract class Protocol<ContextT extends BaseContext> {
    private _transport?: Transport;
    private _requestMessageId = 0;
    private _requestHandlers: Map<string, (request: JSONRPCRequest, ctx: ContextT) => Promise<Result>> = new Map();
    /** Methods registered with an explicit schema; the era gate in `_onrequest` reads it for the Tasks extension names. */
    private _customSchemaRequestMethods = new Set<string>();
    /** Middleware installed by `use`, in registration order across every method (see `_resolveRequestHandler`). */
    private _requestMiddleware: Array<{ method: string; middleware: RequestMiddleware<ContextT> }> = [];
    /** Middleware installed by extensions with `ctx.use`; it runs outside `_requestMiddleware`. */
    private _extensionMiddleware: Array<{ method: string; middleware: RequestMiddleware<ContextT> }> = [];
    private readonly _wireMiddleware = new WireMiddleware(this._onerror.bind(this));
    // The handler run that `_onnotification` last started, for the middleware around it to await.
    private _notificationDispatch?: Promise<void>;
    /** Extension result kinds accepted per method (see `acceptResultType`). */
    private _acceptedResultTypes: Map<string, Set<string>> = new Map();
    private _requestHandlerAbortControllers: Map<RequestId, AbortController> = new Map();
    private _notificationHandlers: Map<string, (notification: JSONRPCNotification, codec: WireCodec) => Promise<void>> = new Map();
    private _responseHandlers: Map<number, (response: JSONRPCResultResponse | Error) => void> = new Map();
    private _progressHandlers: Map<number, ProgressCallback> = new Map();
    private _timeoutInfo: Map<number, TimeoutInfo> = new Map();
    private _pendingDebouncedNotifications = new Set<string>();

    /**
     * The protocol version negotiated for the current connection (`undefined`
     * before negotiation completes), which determines the wire era this
     * instance speaks. Set by the SDK's negotiation and initialize paths
     * (`Client.connect`, `Server._oninitialize`).
     */
    protected _negotiatedProtocolVersion?: string;

    static {
        writeNegotiatedProtocolVersion = (instance, version) => {
            instance._negotiatedProtocolVersion = version;
        };
        writeInstrumentation = (instance, instrumentation) => {
            instance._instrumentation = instrumentation;
        };
    }

    private _instrumentation?: ProtocolInstrumentation;

    protected _supportedProtocolVersions: string[];

    /**
     * Callback for when the connection is closed for any reason.
     *
     * This is invoked when {@linkcode Protocol.close | close()} is called as well.
     */
    onclose?: () => void;

    /**
     * Callback for when an error occurs.
     *
     * Note that errors are not necessarily fatal; they are used for reporting any kind of exceptional condition out of band.
     */
    onerror?: (error: Error) => void;

    /**
     * A handler to invoke for any request types that do not have their own handler installed.
     */
    fallbackRequestHandler?: (request: JSONRPCRequest, ctx: ContextT) => Promise<Result>;

    /**
     * A handler to invoke for any notification types that do not have their own handler installed.
     */
    fallbackNotificationHandler?: (notification: Notification) => Promise<void>;

    constructor(private _options?: ProtocolOptions) {
        this._supportedProtocolVersions = _options?.supportedProtocolVersions ?? SUPPORTED_PROTOCOL_VERSIONS;

        this.setNotificationHandler('notifications/cancelled', notification => {
            this._oncancel(notification);
        });

        this.setNotificationHandler('notifications/progress', notification => {
            return this._onprogress(notification);
        });

        this.setRequestHandler(
            'ping',
            // Automatic pong by default.
            _request => ({}) as Result
        );
    }

    /**
     * Builds the context object for request handlers. Subclasses must override
     * to return the appropriate context type (e.g., ServerContext adds HTTP request info).
     */
    protected abstract buildContext(ctx: BaseContext, transportInfo?: MessageExtraInfo): ContextT;

    /**
     * Drop consult for inbound messages whose transport did not classify them
     * at the edge — long-lived channels such as stdio, where a role class may
     * need to decline traffic the negotiated era has no answer for (the
     * client-side inbound-request drop on modern-era connections: the
     * 2026-07-28 era has no server→client request channel, and on stdio the
     * client must never write JSON-RPC responses).
     *
     * Consulted ONLY when the transport supplied no
     * {@linkcode MessageExtraInfo.classification}: edge-classified traffic
     * never reaches the hook. Returning `'drop'` discards the message without
     * writing any response (requests are surfaced via `onerror`). The base
     * implementation returns `undefined`: unclassified traffic keeps today's
     * dispatch path unchanged. Era selection never happens here — era is
     * instance state, owned by the serving entry that constructed and
     * connected the instance.
     */
    protected _shouldDropInbound(_message: JSONRPCRequest | JSONRPCNotification): 'drop' | undefined {
        return undefined;
    }

    /**
     * The per-request `_meta` envelope this instance attaches to every outgoing
     * request and notification, when one applies. The base implementation
     * returns `undefined` (no envelope — the 2025-era posture, so legacy-era
     * outbound traffic is byte-identical to a build without this seam).
     * `Client` overrides it on a connection that negotiated a modern (2026-07-28+)
     * era to return the reserved protocol-version / client-info /
     * client-capabilities keys. User-supplied `_meta` keys take precedence over
     * the auto-attached ones.
     */
    protected _outboundMetaEnvelope(): Readonly<Record<string, unknown>> | undefined {
        return undefined;
    }

    /**
     * Attach this instance's outbound `_meta` envelope (when one is configured)
     * to a request or notification. A no-op when the seam returns `undefined`
     * — the message returns by reference, so the legacy-era wire stays
     * byte-identical. User-supplied `_meta` keys are spread last so they win
     * over the auto-attached envelope keys.
     */
    private _envelopeOutbound<T extends JSONRPCRequest | JSONRPCNotification>(message: T): T {
        const envelope = this._outboundMetaEnvelope();
        if (envelope === undefined) {
            return message;
        }
        const params = (message.params ?? {}) as { _meta?: Record<string, unknown> };
        return {
            ...message,
            params: { ...params, _meta: { ...envelope, ...params._meta } }
        };
    }

    /**
     * Extension point for non-`complete` decoded results in the response
     * funnel: a result the wire codec discriminated into a kind other than
     * `'complete'` or `'invalid'` is handed here for the role class to
     * resolve. The base default surfaces it as a typed
     * {@linkcode SdkErrorCode.UnsupportedResultType} error (no retry).
     *
     * Intended consumers (named so the seam stays accountable):
     * - the `Client`'s multi-round-trip auto-fulfilment engine, which fulfils
     *   `'input_required'` results through the registered
     *   elicitation/sampling/roots handlers and retries via `flow.retry`;
     * - a future client-side terminal-result handler for
     *   `subscriptions/listen`, when the spec defines one.
     *
     * `Server` instances never receive `input_required` responses on their
     * outbound legs and leave the base behavior in place.
     */
    protected _resolveNonCompleteResult<T extends StandardSchemaV1>(
        decoded: ReturnType<WireCodec['decodeResult']> & { kind: 'input_required' },
        flow: NonCompleteResultFlow<T>
    ): Promise<unknown> {
        return Promise.reject(
            new SdkError(SdkErrorCode.UnsupportedResultType, `Unsupported result type '${decoded.kind}' for ${flow.request.method}`, {
                resultType: decoded.kind,
                method: flow.request.method
            })
        );
    }

    /**
     * Protected accessor for a registered request handler. Used by role
     * classes that dispatch synthesized requests through the same stored
     * handler chain (e.g. the `Client` fulfilling an embedded multi-round-trip
     * input request).
     */
    protected _getRequestHandler(method: string): ((request: JSONRPCRequest, ctx: ContextT) => Promise<Result>) | undefined {
        const handler = this._requestHandlers.get(method);
        return handler === undefined ? undefined : this._withMiddleware(method, handler);
    }

    private async _oncancel(notification: CancelledNotification): Promise<void> {
        // `requestId` is optional on the 2025-era wire schema. Absent is the
        // only thing that means "no id": `0` and `''` are legal request ids.
        if (notification.params.requestId === undefined) {
            return;
        }
        // Handle request cancellation
        const controller = this._requestHandlerAbortControllers.get(notification.params.requestId);
        controller?.abort(notification.params.reason);
    }

    private _setupTimeout(
        messageId: number,
        timeout: number,
        maxTotalTimeout: number | undefined,
        onTimeout: () => void,
        resetTimeoutOnProgress: boolean = false
    ) {
        this._timeoutInfo.set(messageId, {
            timeoutId: setTimeout(onTimeout, timeout),
            startTime: Date.now(),
            timeout,
            maxTotalTimeout,
            resetTimeoutOnProgress,
            onTimeout
        });
    }

    private _resetTimeout(messageId: number): boolean {
        const info = this._timeoutInfo.get(messageId);
        if (!info) return false;

        const totalElapsed = Date.now() - info.startTime;
        if (info.maxTotalTimeout && totalElapsed >= info.maxTotalTimeout) {
            this._timeoutInfo.delete(messageId);
            throw new SdkError(SdkErrorCode.RequestTimeout, 'Maximum total timeout exceeded', {
                maxTotalTimeout: info.maxTotalTimeout,
                totalElapsed
            });
        }

        clearTimeout(info.timeoutId);
        info.timeoutId = setTimeout(info.onTimeout, info.timeout);
        return true;
    }

    private _cleanupTimeout(messageId: number) {
        const info = this._timeoutInfo.get(messageId);
        if (info) {
            clearTimeout(info.timeoutId);
            this._timeoutInfo.delete(messageId);
        }
    }

    /**
     * Attaches to the given transport, starts it, and starts listening for messages.
     *
     * The caller assumes ownership of the {@linkcode Transport}, replacing any callbacks that have already been set, and expects that it is the only user of the {@linkcode Transport} instance going forward.
     */
    async connect(transport: Transport): Promise<void> {
        // Wait for asynchronous extension setups; a failed one fails the connect.
        const extensionsReady = extensionStateOf(this)?.ready;
        if (extensionsReady !== undefined) await extensionsReady;
        assertExtensionRequirements(this);
        this._dropHeldResponses();
        this._transport = transport;
        const _onclose = this.transport?.onclose;
        this._transport.onclose = () => {
            try {
                _onclose?.();
            } finally {
                this._onclose();
            }
        };

        const _onerror = this.transport?.onerror;
        this._transport.onerror = (error: Error) => {
            _onerror?.(error);
            this._onerror(error);
        };

        const _onmessage = this._transport?.onmessage;
        this._transport.onmessage = (message, extra) => {
            _onmessage?.(message, extra);
            if (isJSONRPCResultResponse(message) || isJSONRPCErrorResponse(message)) {
                if (!this._wireMiddleware.claim(message)) this._onresponse(message);
            } else if (isJSONRPCRequest(message)) {
                this._onrequest(message, extra);
            } else if (isJSONRPCNotification(message)) {
                this._onnotificationThroughMiddleware(message, extra);
            } else {
                this._onerror(new Error(`Unknown message type: ${JSON.stringify(message)}`));
            }
        };

        // Pass supported protocol versions to transport for header validation
        transport.setSupportedProtocolVersions?.(this._supportedProtocolVersions);

        await this._transport.start();
    }

    /**
     * Transport-close hook. Subclass overrides MUST call `super._onclose()`
     * after their own cleanup — base teardown (response-handler settlement,
     * timeout clearing, in-flight request abort) does not run otherwise.
     */
    protected _onclose(): void {
        const responseHandlers = this._responseHandlers;
        this._responseHandlers = new Map();
        this._progressHandlers.clear();
        this._pendingDebouncedNotifications.clear();

        // A response that arrived before the close still reaches its caller once middleware is done with it.
        for (const [id, handler] of responseHandlers) {
            if (!this._wireMiddleware.isHolding(id)) continue;
            responseHandlers.delete(id);
            this._responseHandlers.set(id, handler);
        }
        for (const id of this._timeoutInfo.keys()) {
            if (!this._responseHandlers.has(id)) this._cleanupTimeout(id);
        }

        const requestHandlerAbortControllers = this._requestHandlerAbortControllers;
        this._requestHandlerAbortControllers = new Map();

        const error = new SdkError(SdkErrorCode.ConnectionClosed, 'Connection closed');

        this._transport = undefined;

        try {
            this.onclose?.();
        } finally {
            for (const handler of responseHandlers.values()) {
                handler(error);
            }

            for (const controller of requestHandlerAbortControllers.values()) {
                controller.abort(error);
            }
        }
    }

    private _onerror(error: Error): void {
        this.onerror?.(error);
    }

    private _dropsNotification(notification: JSONRPCNotification, extra?: MessageExtraInfo): boolean {
        const codec = this._negotiatedWireCodec();

        // Drop consult (only when the transport did not classify; edge-
        // classified traffic never reaches the hook): a role class may decline
        // unclassified inbound traffic the negotiated era has no answer for.
        if (extra?.classification === undefined && this._shouldDropInbound(notification) === 'drop') {
            return true;
        }

        // Edge→instance handoff check: a classification that disagrees with
        // the instance era means the entry routed another era's traffic onto
        // this instance. That is a routing error — drop the notification and
        // surface it out of band; never serve it on a guessed era.
        if (extra?.classification !== undefined) {
            const classified = classifiedWireEra(extra.classification);
            if (classified !== codec.era) {
                this._onerror(
                    new Error(
                        `Era mismatch on inbound notification '${notification.method}': classified as ${classified} but this instance serves ${codec.era}`
                    )
                );
                return true;
            }
        }

        // Era gate — deletions are physical: a spec notification that is not
        // in this era's registry is dropped even when a handler is
        // registered (notifications get no error response; silent drop is
        // the protocol-correct outcome, matching today's unknown-method
        // posture). Methods outside the spec universe are consumer-owned
        // extension notifications and stay era-blind.
        return isSpecNotificationMethod(notification.method) && !codec.hasNotificationMethod(notification.method);
    }

    private _onnotificationThroughMiddleware(notification: JSONRPCNotification, extra?: MessageExtraInfo): void {
        const { method } = notification;
        const namesRequest =
            this._requestHandlers.has(method) && !this._notificationHandlers.has(method) && !this.fallbackNotificationHandler;
        if (namesRequest || !this._wireMiddleware.has('incoming', method)) return this._onnotification(notification, extra);
        if (this._dropsNotification(notification, extra)) return;
        // `_onnotification` reports what the handler throws.
        let reported: unknown;
        this._wireMiddleware
            .notify('incoming', notification, extra?.authInfo, message => {
                const previous = this._notificationDispatch;
                this._onnotification(message, extra);
                if (this._notificationDispatch === previous) return;
                return this._notificationDispatch?.catch(error => {
                    reported = error;
                    throw error;
                });
            })
            .catch(error => {
                if (error !== reported) this._onerror(new Error(`Uncaught error in notification middleware: ${error}`, { cause: error }));
            });
    }

    /**
     * Inbound-notification dispatch. Subclass overrides MUST delegate
     * unmatched traffic to `super._onnotification(rawNotification, extra)` —
     * an override that consumes only what it owns and falls through to base
     * dispatch for everything else.
     */
    protected _onnotification(rawNotification: JSONRPCNotification, extra?: MessageExtraInfo): void {
        // Hide wire-only material from notification handlers too — but ONLY
        // the reserved envelope `_meta` keys (the retry params names are
        // reserved on requests, not notifications). There is no
        // per-notification context, so the lifted envelope keys are dropped,
        // not surfaced; the protocol layer owns them.
        const { message: notification } = liftWireOnlyMaterial(rawNotification, 'notification');

        // Era is instance state: the negotiated protocol version selects the
        // codec for everything this connection receives (legacy until
        // negotiated). Classification is never a per-message era switch — an
        // edge classification is validated against the instance era below.
        const codec = this._negotiatedWireCodec();

        if (this._dropsNotification(rawNotification, extra)) return;

        const handler = this._notificationHandlers.get(notification.method);
        const fallback = this.fallbackNotificationHandler;

        // Ignore notifications not being subscribed to.
        if (handler === undefined && fallback === undefined) {
            return;
        }

        const scope = this._startInbound(
            rawNotification,
            this._notificationHandlers.has(notification.method) || isSpecNotificationMethod(notification.method),
            extra
        );

        // Starting with Promise.resolve() puts any synchronous errors into the monad as well.
        this._notificationDispatch = runInScope(scope, () =>
            Promise.resolve().then(() => (handler === undefined ? fallback!(notification) : handler(notification, codec)))
        );
        this._notificationDispatch.then(
            () => scope?.end({ type: 'delivered' }),
            error => {
                scope?.end({ type: 'failed', error });
                this._onerror(new Error(`Uncaught error in notification handler: ${error}`, { cause: error }));
            }
        );
    }

    private _onrequest(rawRequest: JSONRPCRequest, extra?: MessageExtraInfo): void {
        // Lift wire-only material before dispatch: handlers (including the
        // fallback handler and the per-method schema parse) see exactly the
        // 2025-era shape; the envelope and retry fields surface via ctx.
        const { message: request, lifted } = liftWireOnlyMaterial(rawRequest, 'request');

        // Era is instance state: the negotiated protocol version selects the
        // codec for everything this connection receives (legacy until
        // negotiated). Classification (Q2; produced at the transport/entry
        // edge — this layer only CONSUMES MessageExtraInfo.classification) is
        // never a per-message era switch — it is validated against the
        // instance era below. Hand-wired legacy transports never classify, so
        // their behavior is untouched.
        const codec = this._negotiatedWireCodec();

        // Drop consult (only when the transport did not classify; edge-
        // classified traffic never reaches the hook): a role class may decline
        // unclassified inbound traffic the negotiated era has no answer for.
        if (extra?.classification === undefined && this._shouldDropInbound(rawRequest) === 'drop') {
            this._onerror(new Error(`Dropped inbound request '${rawRequest.method}': not servable on this connection's protocol era`));
            return;
        }

        // Capture the current transport at request time to ensure responses go to the correct client
        const capturedTransport = this._transport;

        const scope = this._startInbound(
            rawRequest,
            this._requestHandlers.has(request.method) || isSpecRequestMethod(request.method),
            extra
        );

        const sendErrorResponse = (code: number, message: string, data?: unknown) => {
            scope?.end({ type: 'error', error: { code, message } });
            const errorResponse: JSONRPCErrorResponse = {
                jsonrpc: '2.0',
                id: request.id,
                error: { code, message, ...(data !== undefined && { data }) }
            };
            capturedTransport
                ?.send(errorResponse)
                .catch(error => this._onerror(new Error(`Failed to send an error response: ${error}`, { cause: error })));
        };

        // Edge→instance handoff check: a classification that disagrees with
        // the instance era means the entry routed another era's traffic onto
        // this instance. That is a routing error: answer with the typed era
        // error (−32022 Unsupported protocol version) and surface it out of
        // band — never serve the request on a guessed era.
        if (extra?.classification !== undefined) {
            const classified = classifiedWireEra(extra.classification);
            if (classified !== codec.era) {
                this._onerror(
                    new Error(
                        `Era mismatch on inbound request '${request.method}': classified as ${classified} but this instance serves ${codec.era}`
                    )
                );
                // `requested` echoes the protocol version the classification
                // actually named when it carried one; the wire-era label is
                // only the fallback for classifications without an exact
                // revision.
                const requested = extra.classification.revision ?? classified;
                sendErrorResponse(ProtocolErrorCode.UnsupportedProtocolVersion, `Unsupported protocol version: ${requested}`, {
                    // Per spec, `supported` is the full list of protocol
                    // versions the receiver supports — not just the version
                    // this connection is on — so the peer can pick a mutually
                    // supported version from the error alone. (Revisit when
                    // instances are bound to the modern era at the entry: a
                    // bound instance's configured list may not name the
                    // revision it was bound to.)
                    supported: this._supportedProtocolVersions,
                    requested
                });
                return;
            }
        }

        // Era gate — deletions are physical: a spec method that is not in
        // this era's registry is −32601 BY ABSENCE, before any handler
        // lookup, even when a handler is registered (a custom handler cannot
        // shadow a deleted spec method across eras). Methods outside the
        // spec universe are consumer-owned extension methods and stay
        // era-blind.
        // Exception: the Tasks extension names (SEP-2663), when registered with an explicit schema.
        if (
            isSpecRequestMethod(request.method) &&
            !codec.hasRequestMethod(request.method) &&
            !(isExtensionReusedRequestMethod(request.method) && this._customSchemaRequestMethods.has(request.method))
        ) {
            sendErrorResponse(ProtocolErrorCode.MethodNotFound, 'Method not found');
            return;
        }

        const handler = this._resolveRequestHandler(request.method, rawRequest);

        if (handler === undefined) {
            sendErrorResponse(ProtocolErrorCode.MethodNotFound, 'Method not found');
            return;
        }

        // Envelope enforcement: the 2026 era requires the per-request `_meta`
        // envelope on every request (spec.types.2026-07-28 RequestParams).
        // The lift extracted it above; the era codec validates requiredness.
        // Deliberately AFTER the era gate and the handler-existence check:
        // an unknown method answers −32601 even when the envelope is also
        // missing — method existence outranks parameter validity. (The
        // canonical precedence table for the full inbound validation ladder
        // arrives with the validation-ladder milestone; this site encodes
        // only the −32601-over-−32602 rule.)
        const envelopeError = codec.checkInboundEnvelope(lifted);
        if (envelopeError !== undefined) {
            sendErrorResponse(ProtocolErrorCode.InvalidParams, envelopeError);
            return;
        }

        const authInfo = extra?.authInfo;
        // Related sends resolve through the SAME instance era as every other
        // sender (the per-request/instance asymmetry is deliberately gone):
        // the codec is resolved at send time from the connection state.
        const sendNotification = (notification: Notification, options?: NotificationOptions) =>
            this._notificationViaCodec(
                this._resolveOutboundCodec(notification.method),
                notification,
                { ...options, relatedRequestId: request.id },
                authInfo
            );
        const sendRequest = <U extends StandardSchemaV1>(r: Request, resultSchema: U, options?: RequestOptions, explicitSchema = false) =>
            this._requestWithSchemaViaCodec(
                this._resolveOutboundCodec(r.method),
                r,
                resultSchema,
                { ...options, relatedRequestId: request.id },
                explicitSchema
            );

        const abortController = new AbortController();
        this._requestHandlerAbortControllers.set(request.id, abortController);

        // Multi-round-trip retry material: only BARE response objects are
        // surfaced to the handler; entries that look like a wrapped
        // `{method, result}` shape (or are not objects at all) are dropped
        // and their keys recorded so the handler can re-issue the input
        // request instead of hard-failing (D-059 posture).
        const partitionedInputResponses = lifted.inputResponses === undefined ? undefined : partitionInputResponses(lifted.inputResponses);

        const baseCtx: BaseContext = {
            sessionId: capturedTransport?.sessionId,
            mcpReq: {
                id: request.id,
                method: request.method,
                _meta: request.params?._meta,
                ...(lifted.envelope !== undefined && { envelope: lifted.envelope }),
                ...(partitionedInputResponses !== undefined && { inputResponses: partitionedInputResponses.accepted }),
                ...(partitionedInputResponses !== undefined &&
                    partitionedInputResponses.droppedKeys.length > 0 && {
                        droppedInputResponseKeys: partitionedInputResponses.droppedKeys
                    }),
                // The accessor surfaces the raw lifted value (captured as the
                // string primitive so the lift record stays collectable); the
                // server seam swaps in the verify hook's decoded payload
                // before the handler runs.
                requestState: lifted.requestState === undefined ? NO_REQUEST_STATE : requestStateAccessor(lifted.requestState),
                signal: abortController.signal,
                // BaseContext.mcpReq.send is declared with two overloads (spec-method-keyed and explicit-schema). Arrow
                // literals can't carry overload signatures, so the inferred single-signature type isn't assignable to
                // that overloaded property type. The cast is sound: this impl dispatches both overload paths via the
                // isStandardSchema guard, and sendRequest validates the result against the resolved schema either way.
                send: ((r: Request, schemaOrOptions?: StandardSchemaV1 | RequestOptions, maybeOptions?: RequestOptions) => {
                    // Related requests resolve through the instance era at
                    // send time, exactly like direct sends: era-gate first,
                    // then method-keyed schema resolution.
                    const sendCodec = this._resolveOutboundCodec(r.method);
                    this._assertOutboundRequestInEra(sendCodec, r.method);
                    if (isStandardSchema(schemaOrOptions)) {
                        return sendRequest(r, schemaOrOptions, maybeOptions, true);
                    }
                    const validate = codecResultValidator(sendCodec, r.method);
                    if (validate === undefined) {
                        throw new TypeError(
                            `'${r.method}' is not a spec method; pass a result schema as the second argument to ctx.mcpReq.send().`
                        );
                    }
                    return sendRequest(r, validate, schemaOrOptions);
                }) as BaseContext['mcpReq']['send'],
                notify: sendNotification
            },
            http: extra?.authInfo ? { authInfo: extra.authInfo } : undefined
        };
        const ctx = this.buildContext(baseCtx, extra);

        if (scope !== undefined) {
            abortController.signal.addEventListener('abort', () => scope.end(outcomeForAbort(abortController.signal.reason)), {
                once: true
            });
        }

        // Starting with Promise.resolve() puts any synchronous errors into the monad as well.
        // Only the handler runs in the instrumentation's context; encoding and sending do not need it.
        runInScope(scope, () => Promise.resolve().then(() => handler(request, ctx)))
            .then(
                async result => {
                    if (abortController.signal.aborted) {
                        // Request was cancelled
                        return;
                    }

                    // The outbound stamp seam: the era codec maps the neutral
                    // handler result to its wire shape. The 2025-era codec is
                    // the identity (never-stamp); the 2026-era codec stamps
                    // `resultType` and enforces the deleted-field set. A throw
                    // here is a NEW failure mode between handler success and
                    // the transport send (and the seam grows ttlMs/cacheScope
                    // stamping content in M3.2) — it must answer the peer with
                    // −32603 rather than stranding the request until timeout.
                    let encoded: Result;
                    try {
                        encoded = codec.encodeResult(request.method, result, this._outboundServerInfo());
                    } catch (error) {
                        this._onerror(new Error(`Failed to encode result for ${request.method}: ${error}`, { cause: error }));
                        sendErrorResponse(ProtocolErrorCode.InternalError, 'Internal error');
                        return;
                    }

                    scope?.end({ type: 'result', result: encoded });
                    const response: JSONRPCResponse = {
                        result: encoded,
                        jsonrpc: '2.0',
                        id: request.id
                    };
                    await capturedTransport?.send(response);
                },
                async error => {
                    if (abortController.signal.aborted) {
                        // Request was cancelled
                        return;
                    }

                    // The error half of the encode seam: the era codec selects
                    // the wire code for a handler-thrown error, so per-era
                    // wire-code policy lives in the codec rather than in any
                    // handler. Non-integer codes still fall through to −32603.
                    const thrownCode = Number.isSafeInteger(error['code']) ? (error['code'] as number) : ProtocolErrorCode.InternalError;
                    const errorResponse: JSONRPCErrorResponse = {
                        jsonrpc: '2.0',
                        id: request.id,
                        error: {
                            code: codec.encodeErrorCode(thrownCode),
                            message: error.message ?? 'Internal error',
                            ...(error['data'] !== undefined && { data: error['data'] })
                        }
                    };
                    if (noHandlerErrors.has(error)) noHandlerResponses.add(errorResponse);
                    scope?.end({
                        type: 'error',
                        error: { code: errorResponse.error.code, message: errorResponse.error.message },
                        cause: error
                    });
                    await capturedTransport?.send(errorResponse);
                }
            )
            .catch(error => this._onerror(new Error(`Failed to send response: ${error}`, { cause: error })))
            .finally(() => {
                // Ends the subscription when middleware answered while it was still open.
                if (request.method === 'subscriptions/listen') abortController.abort();
                if (this._requestHandlerAbortControllers.get(request.id) === abortController) {
                    this._requestHandlerAbortControllers.delete(request.id);
                }
            });
    }

    private _onprogress(notification: ProgressNotification): void {
        const { progressToken, ...params } = notification.params;
        const messageId = Number(progressToken);

        const handler = this._progressHandlers.get(messageId);
        if (!handler) {
            this._onerror(new Error(`Received a progress notification for an unknown token: ${JSON.stringify(notification)}`));
            return;
        }

        const responseHandler = this._responseHandlers.get(messageId);
        const timeoutInfo = this._timeoutInfo.get(messageId);

        if (timeoutInfo && responseHandler && timeoutInfo.resetTimeoutOnProgress) {
            try {
                this._resetTimeout(messageId);
            } catch (error) {
                // Clean up if maxTotalTimeout was exceeded
                this._responseHandlers.delete(messageId);
                this._progressHandlers.delete(messageId);
                this._cleanupTimeout(messageId);
                responseHandler(error as Error);
                return;
            }
        }

        // Returned so an async callback's rejection reaches onerror, like a synchronous throw.
        return handler(params);
    }

    /**
     * Inbound-response dispatch. Subclass overrides MUST delegate unmatched
     * traffic to `super._onresponse(response)` — an override that consumes
     * only what it owns and falls through to base dispatch for everything
     * else.
     */
    protected _onresponse(response: JSONRPCResponse | JSONRPCErrorResponse): void {
        const messageId = Number(response.id);

        const handler = this._responseHandlers.get(messageId);
        if (handler === undefined) {
            this._onerror(new Error(`Received a response for an unknown message ID: ${JSON.stringify(response)}`));
            return;
        }

        this._responseHandlers.delete(messageId);
        this._cleanupTimeout(messageId);
        // Deferred so progress notifications received before this response, still queued on microtasks, reach the handler.
        void Promise.resolve().then(() => this._progressHandlers.delete(messageId));

        if (isJSONRPCResultResponse(response)) {
            handler(response);
        } else {
            const error = ProtocolError.fromError(response.error.code, response.error.message, response.error.data);
            handler(error);
        }
    }

    get transport(): Transport | undefined {
        return this._transport;
    }

    /**
     * Closes the connection.
     */
    async close(): Promise<void> {
        this._dropHeldResponses();
        await this._transport?.close();
    }

    // A response inside middleware outlives the peer's close, but not this side's own close or reconnect.
    private _dropHeldResponses(): void {
        this._wireMiddleware.releaseHeld();
        if (this._transport !== undefined) return;
        for (const handler of this._responseHandlers.values()) handler(new SdkError(SdkErrorCode.ConnectionClosed, 'Connection closed'));
    }

    /**
     * A method to check if a capability is supported by the remote side, for the given method to be called.
     *
     * This should be implemented by subclasses.
     */
    protected abstract assertCapabilityForMethod(method: RequestMethod | string): void;

    /**
     * A method to check if a notification is supported by the local side, for the given method to be sent.
     *
     * This should be implemented by subclasses.
     */
    protected abstract assertNotificationCapability(method: NotificationMethod | string): void;

    /**
     * A method to check if a request handler is supported by the local side, for the given method to be handled.
     *
     * This should be implemented by subclasses.
     */
    protected abstract assertRequestHandlerCapability(method: string): void;

    /**
     * Sends a request and waits for a response.
     *
     * For spec methods the result schema is resolved automatically from the method name
     * and the return type is method-keyed. For custom (non-spec) methods, pass a
     * `resultSchema` as the second argument; the response is validated against it and
     * the return type is inferred from the schema.
     *
     * Do not use this method to emit notifications! Use {@linkcode Protocol.notification | notification()} instead.
     */
    request<M extends RequestMethod>(
        request: { method: M; params?: Record<string, unknown> },
        options?: RequestOptions
    ): Promise<ResultTypeMap[M]>;
    request<T extends StandardSchemaV1>(
        request: Request,
        resultSchema: T,
        options?: RequestOptions
    ): Promise<StandardSchemaV1.InferOutput<T>>;
    request(request: Request, schemaOrOptions?: StandardSchemaV1 | RequestOptions, maybeOptions?: RequestOptions): Promise<unknown> {
        const codec = this._resolveOutboundCodec(request.method);
        if (isStandardSchema(schemaOrOptions)) {
            // Only the Tasks extension names skip the era gate here; every other spec method stays gated.
            if (!isExtensionReusedRequestMethod(request.method)) this._assertOutboundRequestInEra(codec, request.method);
            return this._requestWithSchemaViaCodec(codec, request, schemaOrOptions, maybeOptions, true);
        }
        this._assertOutboundRequestInEra(codec, request.method);
        const validate = codecResultValidator(codec, request.method);
        if (validate === undefined) {
            throw new TypeError(`'${request.method}' is not a spec method; pass a result schema as the second argument to request().`);
        }
        return this._requestWithSchemaViaCodec(codec, request, validate, schemaOrOptions);
    }

    /**
     * The wire codec for this instance's negotiated era — the phase-2 truth:
     * everything an established connection sends and receives resolves
     * through it. Legacy until a version has been negotiated.
     */
    private _negotiatedWireCodec(): WireCodec {
        return codecForVersion(this._negotiatedProtocolVersion);
    }

    /**
     * Protected accessor for the instance's negotiated wire codec, for role
     * classes (Client/Server/McpServer) routing era-dependent behavior
     * through the codec's function-only surface — `samplingResultVariant`,
     * `outboundEnvelope`, `projectCallToolResult` — instead of branching on
     * the protocol version themselves.
     */
    protected _wireCodec(): WireCodec {
        return this._negotiatedWireCodec();
    }

    /**
     * Outbound codec resolution: while the negotiated version is still unset
     * (the negotiation window), lifecycle messages are bootstrap-pinned BY
     * METHOD — they self-identify their era (`initialize` IS the legacy
     * handshake, `server/discover` IS the modern probe). Once a version has
     * been negotiated, the instance era is authoritative for everything — a
     * negotiated session never re-routes a method onto the other era.
     */
    private _resolveOutboundCodec(method: string): WireCodec {
        if (this._negotiatedProtocolVersion === undefined) {
            const pinned = bootstrapOutboundCodec(method);
            if (pinned) return pinned;
        }
        return this._negotiatedWireCodec();
    }

    /**
     * Era gate for outbound requests — deletions are physical in BOTH
     * directions: sending a spec method that the resolved era does not define
     * dies locally with a typed error before anything reaches the transport.
     * Methods outside the spec universe are consumer-owned extension methods
     * and stay era-blind.
     */
    private _assertOutboundRequestInEra(codec: WireCodec, method: string): void {
        if (isSpecRequestMethod(method) && !codec.hasRequestMethod(method)) {
            throw new SdkError(
                SdkErrorCode.MethodNotSupportedByProtocolVersion,
                `Method '${method}' is not supported by the negotiated protocol version (wire era ${codec.era})`,
                { method, era: codec.era }
            );
        }
    }

    /**
     * Sends a request and waits for a response, using the provided schema for
     * validation instead of the era registry's method-keyed entry.
     *
     * This is the internal implementation used by SDK methods whose result
     * schema cannot be expressed as a method-keyed registry entry — the one
     * surviving case is `server.createMessage`, whose result schema depends
     * on the REQUEST params (tools vs no tools) — and by callers passing
     * explicit compatibility schemas. Spec methods are still era-gated here:
     * an explicit schema never smuggles a deleted method onto the wire.
     */
    protected _requestWithSchema<T extends StandardSchemaV1>(
        request: Request,
        resultSchema: T,
        options?: RequestOptions
    ): Promise<StandardSchemaV1.InferOutput<T>> {
        const codec = this._resolveOutboundCodec(request.method);
        this._assertOutboundRequestInEra(codec, request.method);
        return this._requestWithSchemaViaCodec(codec, request, resultSchema, options);
    }

    /**
     * The request funnel proper, keyed by the resolved era codec: the codec
     * owns result decoding (raw-first `resultType` discrimination — V-1 —
     * and the era's lift posture) before the schema validation step.
     */
    private _requestWithSchemaViaCodec<T extends StandardSchemaV1>(
        codec: WireCodec,
        request: Request,
        resultSchema: T,
        options?: MirroredRequestOptions,
        // Whether an `acceptResultType` kind reaches the caller's schema (explicit-schema calls) or is refused (typed calls).
        acceptExtensionResultTypes = false
    ): Promise<StandardSchemaV1.InferOutput<T>> {
        const { relatedRequestId, resumptionToken, onresumptiontoken, headers } = options ?? {};
        // Flow start for non-complete result resolution: `maxTotalTimeout`
        // bounds the WHOLE flow, so the budget is measured from the original
        // request, not from when an extension takes over after the first leg.
        const flowStartedAt = Date.now();

        let onAbort: (() => void) | undefined;
        let cleanupMessageId: number | undefined;

        // Ends `useOutgoing` middleware with the error the caller gets.
        const wrapped = this._wireMiddleware.has('outgoing', request.method) ? new AbortController() : undefined;

        // Send the request
        return new Promise<StandardSchemaV1.InferOutput<T>>((resolve, fail) => {
            const reject = (error: unknown) => {
                fail(error);
                wrapped?.abort(error);
            };
            const earlyReject = (error: unknown) => {
                reject(error);
            };

            if (!this._transport) {
                earlyReject(new Error('Not connected'));
                return;
            }

            if (this._options?.enforceStrictCapabilities === true) {
                try {
                    this.assertCapabilityForMethod(request.method);
                } catch (error) {
                    earlyReject(error);
                    return;
                }
            }

            // An already-aborted caller signal must surface the same way an
            // in-flight abort does (`SdkError(RequestTimeout, reason)` via
            // `cancel()` below). Bare `throwIfAborted()` would propagate the
            // raw `signal.reason` instead, so callers that introduce an async
            // hop before `request()` (e.g. a cache freshness check) would see
            // a different rejection type depending on where the abort lands.
            if (options?.signal?.aborted) {
                const reason = options.signal.reason;
                throw reason instanceof SdkError ? reason : new SdkError(SdkErrorCode.RequestTimeout, String(reason));
            }

            // Spec basic/patterns/cancellation §Transport-Specific (2026-07-28):
            // on Streamable HTTP, closing the per-request SSE stream IS the
            // cancellation signal — "no notifications/cancelled message is
            // required or expected". When the negotiated era is modern AND the
            // transport opens a per-request stream (`hasPerRequestStream`),
            // cancel() aborts that stream via `requestSignal` INSTEAD OF
            // POSTing `notifications/cancelled`. Every other (era × transport)
            // combination — legacy era on any transport, modern era on stdio /
            // in-memory — keeps today's `notifications/cancelled` POST path
            // unchanged.
            const streamCloseCancels = codec.era === MODERN_WIRE_REVISION && this._transport.hasPerRequestStream === true;
            const requestAbort = streamCloseCancels ? new AbortController() : undefined;

            const messageId = this._requestMessageId++;
            cleanupMessageId = messageId;
            const jsonrpcRequest: JSONRPCRequest = {
                ...request,
                jsonrpc: '2.0',
                id: messageId
            };

            if (options?.onprogress) {
                this._progressHandlers.set(messageId, options.onprogress);
                jsonrpcRequest.params = {
                    ...request.params,
                    _meta: {
                        ...request.params?._meta,
                        progressToken: messageId
                    }
                };
            }

            // Per-request envelope auto-attach (after the progressToken merge so
            // both share the same `_meta`): a no-op on the legacy era — the
            // envelope seam returns undefined and the request goes out exactly as
            // built above.
            const { message: outbound, scope } = this._startOutbound(this._envelopeOutbound(jsonrpcRequest));

            let responseReceived = false;

            const cancel = (reason: unknown, outcome: 'timeout' | 'cancelled') => {
                if (responseReceived) {
                    return;
                }
                this._progressHandlers.delete(messageId);
                scope?.end({ type: outcome });

                if (requestAbort === undefined) {
                    // "A client MUST NOT attempt to cancel its `initialize`
                    // request" (spec basic/lifecycle, mirrored on
                    // `CancelledNotification`). The handshake is the one request
                    // whose cancellation is forbidden outright, so an abort or
                    // timeout on it settles purely locally: the promise still
                    // rejects below, but nothing goes on the wire. Only the
                    // legacy era can reach this — `initialize` is absent from the
                    // modern registry, which negotiates via `server/discover`.
                    const requestId = wrapped === undefined ? messageId : this._wireMiddleware.awaitedId(messageId);
                    if (request.method !== 'initialize' && requestId !== undefined) {
                        this._sendNotificationMessage(
                            this._envelopeOutbound({
                                jsonrpc: '2.0',
                                method: 'notifications/cancelled',
                                params: {
                                    requestId,
                                    reason: String(reason)
                                }
                            }),
                            { relatedRequestId, resumptionToken, onresumptiontoken }
                        ).catch(error => this._onerror(new Error(`Failed to send cancellation: ${error}`, { cause: error })));
                    }
                } else {
                    // Modern-era per-request-stream transport: aborting the
                    // request's underlying stream IS the spec cancel signal.
                    // The transport already swallows the resulting AbortError
                    // (no spurious `onerror`); a post-abort send() rejection
                    // re-hits an already-settled promise below and is a no-op.
                    requestAbort.abort();
                }

                // Wrap the reason in an SdkError if it isn't already
                const error = reason instanceof SdkError ? reason : new SdkError(SdkErrorCode.RequestTimeout, String(reason));
                reject(error);
            };

            this._responseHandlers.set(messageId, response => {
                if (options?.signal?.aborted) {
                    return;
                }
                responseReceived = true;

                if (response instanceof Error) {
                    scope?.end(outcomeForError(response));
                    return reject(response);
                }

                // Extension result kinds (see `acceptResultType`) reach an explicit schema as-is; typed calls refuse them on every era.
                if (this._isAcceptedResultType(request.method, response.result)) {
                    if (!acceptExtensionResultTypes) {
                        const resultType = (response.result as { resultType: string }).resultType;
                        reject(
                            new SdkError(
                                SdkErrorCode.UnsupportedResultType,
                                `Unsupported result type '${resultType}' for ${request.method}: pass a result schema to request() to receive it`,
                                { resultType, method: request.method }
                            )
                        );
                        return;
                    }
                    validateStandardSchema(resultSchema, response.result).then(parseResult => {
                        if (parseResult.success) {
                            resolve(parseResult.data);
                        } else {
                            reject(new SdkError(SdkErrorCode.InvalidResult, `Invalid result for ${request.method}: ${parseResult.error}`));
                        }
                    }, reject);
                    return;
                }

                // Codec decode hop — the structural V-1 home. The era codec
                // owns the raw-first resultType postures (Q1-SD3):
                // - 2026 era: REQUIRED discriminator; absent → typed error
                //   naming the spec violation; input_required → driver seam;
                //   unknown kind → invalid, no retry; complete → wire-exact
                //   parse then lift.
                // - 2025 era: resultType is foreign vocabulary → strip-on-
                //   lift, then today's schema validation decides.
                // Either way a non-complete body can never be masked into a
                // hollow success by a tolerant result schema.
                // Guarded: this callback runs synchronously inside
                // `_onresponse`, so a throw out of the decode hop would
                // otherwise propagate into the transport's onmessage instead
                // of failing this request.
                let decoded: ReturnType<WireCodec['decodeResult']>;
                try {
                    decoded = codec.decodeResult(request.method, response.result);
                } catch (error) {
                    const decodeError = error instanceof Error ? error : new Error(String(error));
                    scope?.end({ type: 'failed', error: decodeError });
                    return reject(decodeError);
                }
                if (decoded.kind === 'invalid') {
                    scope?.end({ type: 'failed', error: decoded.error });
                    return reject(decoded.error);
                }
                if (decoded.kind === 'input_required') {
                    scope?.end({ type: 'result', result: response.result });
                    // Manual mode (the primitive any driver layers over):
                    // hand the input-required value back to the caller.
                    if (options?.allowInputRequired === true) {
                        return resolve(manualInputRequiredValue(decoded) as StandardSchemaV1.InferOutput<T>);
                    }
                    // Non-complete result extension point: the role class may
                    // resolve the flow itself (the Client wires the
                    // multi-round-trip auto-fulfilment engine here). The base
                    // default is the typed UnsupportedResultType error.
                    const flow: NonCompleteResultFlow<T> = {
                        codec,
                        request,
                        resultSchema,
                        options,
                        flowStartedAt,
                        retry: (params, legOptions) =>
                            this._requestWithSchemaViaCodec(
                                codec,
                                params === undefined ? { method: request.method } : { method: request.method, params },
                                resultSchema,
                                { ...legOptions, [PARAM_HEADERS]: options?.[PARAM_HEADERS] },
                                acceptExtensionResultTypes
                            )
                    };
                    // Embedded input requests are fulfilled in this leg's context, so their spans nest under it.
                    const inputRequired = decoded;
                    return resolve(
                        runInScope(scope, () => this._resolveNonCompleteResult(inputRequired, flow)) as Promise<
                            StandardSchemaV1.InferOutput<T>
                        >
                    );
                }
                const result = decoded.result;

                validateStandardSchema(resultSchema, result).then(
                    parseResult => {
                        if (parseResult.success) {
                            scope?.end({ type: 'result', result: response.result });
                            resolve(parseResult.data);
                        } else {
                            const error = new SdkError(
                                SdkErrorCode.InvalidResult,
                                `Invalid result for ${request.method}: ${parseResult.error}`
                            );
                            scope?.end({ type: 'failed', error });
                            reject(error);
                        }
                    },
                    error => {
                        scope?.end({ type: 'failed', error });
                        reject(error);
                    }
                );
            });

            onAbort = () => cancel(options?.signal?.reason, 'cancelled');
            options?.signal?.addEventListener('abort', onAbort, { once: true });

            const timeout = options?.timeout ?? DEFAULT_REQUEST_TIMEOUT_MSEC;
            const timeoutHandler = () => cancel(new SdkError(SdkErrorCode.RequestTimeout, 'Request timed out', { timeout }), 'timeout');

            this._setupTimeout(messageId, timeout, options?.maxTotalTimeout, timeoutHandler, options?.resetTimeoutOnProgress ?? false);

            const transport = this._transport;
            const sendOptions = { relatedRequestId, resumptionToken, onresumptiontoken, headers, requestSignal: requestAbort?.signal };
            runInScope(scope, () =>
                wrapped === undefined
                    ? transport.send(outbound, sendOptions)
                    : this._sendThroughMiddleware(transport, outbound, sendOptions, wrapped.signal, {
                          stream: requestAbort,
                          headers: options?.[PARAM_HEADERS],
                          nextId: () => {
                              if (this._transport !== transport) reject(new SdkError(SdkErrorCode.ConnectionClosed, 'Connection closed'));
                              wrapped.signal.throwIfAborted();
                              return this._requestMessageId++;
                          }
                      })
            ).catch(error => {
                this._progressHandlers.delete(messageId);
                scope?.end({ type: 'failed', error });
                reject(error);
            });
        }).finally(() => {
            // Per-request cleanup that must run on every exit path. Consolidated
            // here so new exit paths added to the promise body can't forget it.
            // _progressHandlers is NOT cleaned up here: _onresponse deletes it
            // on resolution, and error paths above delete it inline.
            if (onAbort) {
                options?.signal?.removeEventListener('abort', onAbort);
            }
            if (cleanupMessageId !== undefined) {
                this._responseHandlers.delete(cleanupMessageId);
                this._cleanupTimeout(cleanupMessageId);
            }
            wrapped?.abort();
        });
    }

    // Writes a request to the transport inside its `useOutgoing` middleware, which `signal` ends.
    protected _sendThroughMiddleware(
        transport: Transport,
        request: JSONRPCRequest,
        options: TransportSendOptions,
        signal: AbortSignal,
        { stream, ...pending }: Pick<PendingRequest, 'headers' | 'nextId'> & { stream?: AbortController } = {}
    ): Promise<void> {
        const { method } = request;
        const codec = this._resolveOutboundCodec(method);
        const streamCloseCancels = codec.era === MODERN_WIRE_REVISION && transport.hasPerRequestStream === true;
        return this._wireMiddleware.send(transport, request, options, {
            signal,
            codec,
            onresponse: response => this._onresponse(response),
            ...pending,
            cancel: requestId => {
                if (streamCloseCancels || method === 'initialize') return stream?.abort();
                const { relatedRequestId } = options;
                this.notification({ method: 'notifications/cancelled', params: { requestId } }, { relatedRequestId }).catch(error =>
                    this._onerror(error)
                );
            }
        });
    }

    /**
     * Emits a notification, which is a one-way message that does not expect a response.
     */
    async notification(notification: Notification, options?: NotificationOptions): Promise<void> {
        return await this._notificationViaCodec(this._resolveOutboundCodec(notification.method), notification, options);
    }

    /**
     * The notification funnel proper, keyed by the resolved era codec —
     * direct sends and related notifications (`ctx.mcpReq.notify`) alike
     * resolve through the instance's negotiated era at send time.
     */
    private async _notificationViaCodec(
        codec: WireCodec,
        notification: Notification,
        options?: NotificationOptions,
        authInfo?: AuthInfo
    ): Promise<void> {
        if (!this._transport) {
            throw new SdkError(SdkErrorCode.NotConnected, 'Not connected');
        }

        // Era gate — outbound deletions are physical for notifications too: a
        // spec notification the resolved era does not define dies locally.
        if (isSpecNotificationMethod(notification.method) && !codec.hasNotificationMethod(notification.method)) {
            throw new SdkError(
                SdkErrorCode.MethodNotSupportedByProtocolVersion,
                `Notification '${notification.method}' is not supported by the negotiated protocol version (wire era ${codec.era})`,
                { method: notification.method, era: codec.era }
            );
        }

        this.assertNotificationCapability(notification.method);

        const jsonrpcNotification = this._envelopeOutbound({ jsonrpc: '2.0' as const, ...notification });

        const debouncedMethods = this._options?.debouncedNotificationMethods ?? [];
        // A notification can only be debounced if it's in the list AND it's "simple"
        // (i.e., has no parameters and no related request ID that could be lost).
        // Absent is the only thing that means "no id" here too: `0` and `''` are
        // legal request ids, and the pending set is keyed by method alone, so
        // treating them as absent lets a related notification be coalesced away.
        const canDebounce =
            debouncedMethods.includes(notification.method) && !notification.params && options?.relatedRequestId === undefined;

        if (canDebounce) {
            // If a notification of this type is already scheduled, do nothing.
            if (this._pendingDebouncedNotifications.has(notification.method)) {
                return;
            }

            // Mark this notification type as pending.
            this._pendingDebouncedNotifications.add(notification.method);

            // Schedule the actual send to happen in the next microtask.
            // This allows all synchronous calls in the current event loop tick to be coalesced.
            Promise.resolve().then(() => {
                // Un-mark the notification so the next one can be scheduled.
                this._pendingDebouncedNotifications.delete(notification.method);

                // SAFETY CHECK: If the connection was closed while this was pending, abort.
                if (!this._transport) {
                    return;
                }

                // Send the notification, but don't await it here to avoid blocking.
                // Handle potential errors with a .catch().
                this._sendNotificationMessage(jsonrpcNotification, options).catch(error => this._onerror(error));
            });

            // Return immediately.
            return;
        }

        await this._sendNotificationMessage(jsonrpcNotification, options, authInfo);
    }

    private _sendNotificationMessage(message: JSONRPCNotification, options?: TransportSendOptions, authInfo?: AuthInfo): Promise<void> {
        if (!this._wireMiddleware.has('outgoing', message.method)) return this._writeNotificationMessage(message, options);
        let writeFailed = false;
        const write = (changed: JSONRPCNotification) =>
            this._writeNotificationMessage(changed, options).catch(error => {
                writeFailed = true;
                throw error;
            });
        return this._wireMiddleware.notify('outgoing', message, authInfo, write).catch(error_ => {
            const error = error_ instanceof Error ? error_ : new Error(String(error_), { cause: error_ });
            if (!writeFailed) middlewareErrors.add(error);
            throw error;
        });
    }

    /** Writes an outbound notification to the transport, observed by the instrumentation when one is configured. */
    private async _writeNotificationMessage(message: JSONRPCNotification, options?: TransportSendOptions): Promise<void> {
        const transport = this._transport;
        if (!transport) return;
        const { message: outbound, scope } = this._startOutbound(message);
        if (scope === undefined) return transport.send(outbound, options);
        try {
            await scope.run(() => transport.send(outbound, options));
        } catch (error) {
            scope.end({ type: 'failed', error });
            throw error;
        }
        scope.end({ type: 'delivered' });
    }

    /** Starts the instrumentation scope for an outbound message and merges its trace-context carrier into `params._meta`. */
    private _startOutbound<T extends JSONRPCRequest | JSONRPCNotification>(message: T): { message: T; scope: GuardedScope | undefined } {
        const instrumentation = this._instrumentation;
        if (instrumentation?.send === undefined) return { message, scope: undefined };
        const params = message.params;
        const carrier = traceContextCarrier(params?._meta);
        const scope = startScope(
            () =>
                instrumentation.send?.({
                    method: message.method,
                    ...('id' in message && { id: message.id }),
                    ...(params !== undefined && { params }),
                    ...this._operationSession(),
                    carrier
                }),
            error => this._onerror(error)
        );
        if (Object.keys(carrier).length === 0) return { message, scope };
        return { message: { ...message, params: { ...params, _meta: { ...params?._meta, ...carrier } } }, scope };
    }

    /** Starts the instrumentation scope for an inbound request or notification. */
    private _startInbound(
        message: JSONRPCRequest | JSONRPCNotification,
        knownMethod: boolean,
        extra?: MessageExtraInfo
    ): GuardedScope | undefined {
        const instrumentation = this._instrumentation;
        if (instrumentation?.receive === undefined) return undefined;
        const params = message.params;
        const meta = params?._meta;
        return startScope(
            () =>
                instrumentation.receive?.({
                    method: message.method,
                    ...('id' in message && { id: message.id }),
                    ...(params !== undefined && { params }),
                    ...(isPlainObject(meta) && { meta }),
                    ...this._operationSession(),
                    knownMethod,
                    ...(extra?.request !== undefined && { httpRequest: extra.request })
                }),
            // Not a closure here: the scope keeps `report` while the handler runs, and must not keep the message with it.
            this._onerror.bind(this)
        );
    }

    private _operationSession(): { sessionId?: string; protocolVersion?: string } {
        const sessionId = this._transport?.sessionId;
        const protocolVersion = this._negotiatedProtocolVersion;
        return { ...(sessionId !== undefined && { sessionId }), ...(protocolVersion !== undefined && { protocolVersion }) };
    }

    /**
     * Registers a handler to invoke when this protocol object receives a request with the given method.
     *
     * Note that this will replace any previous request handler for the same method.
     *
     * For spec methods, pass `(method, handler)`; the request is parsed with the spec
     * schema and the handler receives the typed `Request`. For custom (non-spec)
     * methods, pass `(method, schemas, handler)`; `params` are validated against
     * `schemas.params` and the handler receives the parsed params object directly.
     * Supplying `schemas.result` types the handler's return value.
     *
     * @example Custom request method
     * ```ts source="./protocol.examples.ts#Protocol_setRequestHandler_customMethod"
     * const SearchParams = z.object({ query: z.string(), limit: z.number().optional() });
     * const SearchResult = z.object({ hits: z.array(z.string()) });
     *
     * protocol.setRequestHandler('acme/search', { params: SearchParams, result: SearchResult }, async (params, _ctx) => {
     *     return { hits: [`result for ${params.query}`] };
     * });
     * ```
     */
    setRequestHandler<M extends RequestMethod>(
        method: M,
        handler: (request: RequestTypeMap[M], ctx: ContextT) => HandlerResultTypeMap[M] | Promise<HandlerResultTypeMap[M]>
    ): void;
    setRequestHandler<P extends StandardSchemaV1, R extends StandardSchemaV1 | undefined = undefined>(
        method: string,
        schemas: { params: P; result?: R },
        handler: (params: StandardSchemaV1.InferOutput<P>, ctx: ContextT) => InferHandlerResult<R> | Promise<InferHandlerResult<R>>
    ): void;
    setRequestHandler(
        method: string,
        schemasOrHandler: RequestHandlerSchemas | ((request: unknown, ctx: ContextT) => Result | Promise<Result>),
        maybeHandler?: (params: unknown, ctx: ContextT) => Result | Promise<Result>
    ): void {
        this.assertRequestHandlerCapability(method);

        let stored: (request: JSONRPCRequest, ctx: ContextT) => Promise<Result>;

        if (typeof schemasOrHandler === 'function') {
            if (!isSpecRequestMethod(method)) {
                throw new TypeError(
                    `'${method}' is not a spec request method; pass schemas as the second argument to setRequestHandler().`
                );
            }
            // Dispatch-time schema resolution: the request is parsed with the
            // schema of the era serving this connection (the instance era at
            // dispatch time), never with a schema captured at registration
            // time. On the 2026-07-28 era the demoted server→client methods
            // (elicitation/sampling/roots) are not wire request methods —
            // they reach a handler only as embedded input requests dispatched
            // by the multi-round-trip driver, and parse with the era's
            // in-band schema instead.
            stored = (request, ctx) => {
                const dispatchCodec = this._negotiatedWireCodec();
                let outcome = dispatchCodec.validateRequest(method, request);
                if (!outcome.ok && outcome.reason === 'not-in-era') {
                    outcome = dispatchCodec.validateInputRequest(method, request);
                }
                if (!outcome.ok) {
                    if (outcome.reason === 'not-in-era') {
                        // Unreachable: the dispatch era gate rejects
                        // era-mismatched spec methods with −32601 before any
                        // handler runs.
                        throw new ProtocolError(ProtocolErrorCode.InternalError, `No wire schema for ${method} in the resolved era`);
                    }
                    // Spec-method params that fail the wire schema are the
                    // caller's error, not the server's: answer −32602 Invalid
                    // params (JSON-RPC 2.0), matching the custom-handler path
                    // below (specCorpusDispatch pins this). Before the
                    // function-only WireCodec contract, the Zod parse threw
                    // out of the handler and the funnel mapped it to −32603
                    // Internal error — callers were told the server broke
                    // rather than that their params were wrong.
                    throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Invalid params for ${method}: ${outcome.message}`);
                }
                return Promise.resolve(schemasOrHandler(outcome.value, ctx));
            };
        } else if (maybeHandler) {
            stored = async (request, ctx) => {
                // Custom handlers receive `_meta` present-minus-reserved: the
                // wire-only lift already removed the reserved envelope keys,
                // and the remaining metadata (progressToken, extension keys)
                // is handler material — consistent with the spec-method path.
                // (Behavior migration: `_meta` used to be deleted here.)
                const parsed = await validateStandardSchema(schemasOrHandler.params, { ...request.params });
                if (!parsed.success) {
                    throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Invalid params for ${method}: ${parsed.error}`);
                }
                return maybeHandler(parsed.data, ctx);
            };
        } else {
            throw new TypeError('setRequestHandler: handler is required');
        }

        // The era gate reads how the handler was registered; a method-keyed re-registration ends the exemption.
        if (typeof schemasOrHandler === 'function') {
            this._customSchemaRequestMethods.delete(method);
        } else {
            this._customSchemaRequestMethods.add(method);
        }

        this._requestHandlers.set(method, this._wrapHandler(method, stored));
    }

    /**
     * Installs middleware on the request handler for `method`. The middleware
     * receives the JSON-RPC request, the context, and `next` —
     * the handler it wraps — and may answer itself, transform what `next`
     * returns, or throw a `ProtocolError` that becomes the JSON-RPC error
     * response. `setRequestHandler` is the route handler; this is the
     * middleware around it, Koa-shaped: `await next(request, ctx)` yields the
     * result and the middleware returns what goes on the wire.
     *
     * It wraps requests this side receives. A core notification
     * and a core request this side is never sent
     * throw a `TypeError`.
     *
     * Middleware sits at the JSON-RPC level, before the handler's own
     * steps: wire-only material (the reserved `_meta` envelope keys,
     * `inputResponses`, `requestState`) is already lifted onto `ctx.mcpReq`,
     * params are not validated yet, `ctx.mcpReq.requestState()` is
     * the raw wire value (the server's `requestState.verify` hook has not run),
     * and a result the middleware returns without calling `next` skips the
     * handler's result validation.
     *
     * Middleware composes at dispatch time, so middleware installed before
     * the underlying handler exists (e.g. `tools/call`, which `McpServer`
     * registers on the first tool registration) still applies. With no
     * underlying handler and no fallback, `next` throws `MethodNotFound`;
     * passed through, it is answered as an unknown method (HTTP 404 on a
     * per-request HTTP exchange), as a web framework answers 404 through route
     * middleware. Middleware runs in registration order, the first installed
     * outermost, and all of it inside middleware extensions add with
     * `ctx.use`. Method names are exact — there is no wildcard; what an
     * extension needs every peer to know belongs in its advertised
     * capability, not in per-request middleware.
     *
     * Experimental: may change in a minor release while the extensions SEPs settle.
     *
     * @returns A function that removes the middleware.
     * @deprecated Use `useIncoming`.
     * @experimental
     */
    use(method: RequestMethod | string, middleware: RequestMiddleware<ContextT>): () => void {
        if (typeof middleware !== 'function') {
            throw new TypeError('use: middleware is required');
        }
        this.assertMiddlewareMethod(method);
        const entry = { method, middleware };
        this._requestMiddleware.push(entry);
        return () => {
            const index = this._requestMiddleware.indexOf(entry);
            if (index !== -1) this._requestMiddleware.splice(index, 1);
        };
    }

    /**
     * Installs middleware around each `method` request or notification this
     * side receives, core or custom, before its params are validated.
     *
     * For a request, `await next(request)` runs the handler, and the middleware
     * returns the result to send. For a notification, call `next` before any
     * `await` to forward it, or return without calling it to drop it.
     *
     * @returns A function that removes the middleware.
     * @experimental
     */
    useIncoming(method: RequestMethod, middleware: IncomingMiddleware<ContextT, RequestMethod>): () => void;
    /** The same, for a notification or a custom method. */
    useIncoming<M extends MiddlewareMethod>(method: M, middleware: IncomingMiddleware<ContextT, M>): () => void;
    useIncoming(method: MiddlewareMethod, middleware: IncomingMiddleware<ContextT>): () => void;
    useIncoming(method: string, middleware: unknown): () => void {
        return this._useIncoming(method, middleware, 'app');
    }

    /**
     * Installs middleware around each `method` request or notification this
     * side sends, core or custom.
     *
     * For a request, `await next(request)` sends it and yields the peer's
     * unvalidated result, and what the middleware returns is validated as the
     * peer's. It runs for every round of an `input_required` exchange. For a
     * notification, call `next` before any `await` to forward it, or return
     * without calling it to drop it.
     *
     * @returns A function that removes the middleware.
     * @experimental
     */
    useOutgoing<M extends RequestMethod, F extends OutgoingRequestMiddleware<M> = OutgoingRequestMiddleware<M>>(
        method: M,
        middleware: F
    ): () => void;
    /** The same, for a notification or a custom method. */
    useOutgoing<M extends MiddlewareMethod, F extends OutgoingMiddleware<M> = OutgoingMiddleware<M>>(method: M, middleware: F): () => void;
    useOutgoing(method: MiddlewareMethod, middleware: OutgoingMiddleware): () => void;
    useOutgoing(method: string, middleware: unknown): () => void {
        return this._useOutgoing(method, middleware, 'app');
    }

    private _useIncoming(method: string, middleware: unknown, owner: 'extension' | 'app'): () => void {
        if (typeof middleware !== 'function') throw new TypeError('useIncoming: middleware is required');
        this.assertMiddlewareMethod(method, 'useIncoming');
        const aroundRequest: RequestMiddleware<ContextT> = async (request, ctx, next) => {
            const namesNotification =
                this._notificationHandlers.has(method) && !this._requestHandlers.has(method) && !this.fallbackRequestHandler;
            if (namesNotification) return next(request, ctx);
            const run = middleware as IncomingMiddleware<ContextT, RequestMethod>;
            const result = await run(request, ctx, (changed, nextCtx = ctx) => handled(next(changed, nextCtx)));
            if (typeof result !== 'object' || result === null) throw new Error(`useIncoming: middleware on "${method}" returned no result`);
            return result;
        };
        const entry = { method, middleware: aroundRequest };
        if (!isSpecNotificationMethod(method)) (owner === 'app' ? this._requestMiddleware : this._extensionMiddleware).push(entry);
        const remove = this._wireMiddleware.add('incoming', method, middleware as OutgoingMiddleware, owner);
        return () => {
            this._requestMiddleware = this._requestMiddleware.filter(other => other !== entry);
            remove();
        };
    }

    protected _useOutgoing(method: string, middleware: unknown, owner: 'extension' | 'app'): () => void {
        if (typeof middleware !== 'function') throw new TypeError('useOutgoing: middleware is required');
        this.assertMiddlewareMethod(method, 'useOutgoing');
        return this._wireMiddleware.add('outgoing', method, middleware as OutgoingMiddleware, owner);
    }

    /**
     * Declares that results of `method` may carry `resultType` — a kind an
     * extension defines beyond the spec's `complete` / `input_required`
     * vocabulary (the Tasks extension answers `tools/call` with
     * `resultType: "task"`). A raw response with that discriminator skips the
     * era codec's decode and is validated against the caller's explicit
     * result schema as-is, discriminator included, on the explicit-schema
     * `request(request, resultSchema)` path. Typed spec calls such as
     * `callTool` reject it with `UnsupportedResultType` on either protocol
     * version. Client extensions reach this through
     * `ctx.acceptResultType` in their `setup`.
     *
     * Experimental: may change in a minor release while the extensions SEPs settle.
     *
     * @returns A function that withdraws the declaration.
     * @experimental
     */
    acceptResultType(method: string, resultType: string): () => void {
        const accepted = this._acceptedResultTypes.get(method) ?? new Set<string>();
        accepted.add(resultType);
        this._acceptedResultTypes.set(method, accepted);
        return () => {
            const current = this._acceptedResultTypes.get(method);
            current?.delete(resultType);
            if (current?.size === 0) this._acceptedResultTypes.delete(method);
        };
    }

    private _isAcceptedResultType(method: string, raw: unknown): boolean {
        const accepted = this._acceptedResultTypes.get(method);
        if (accepted === undefined || !isPlainObject(raw)) return false;
        const resultType = raw['resultType'];
        return typeof resultType === 'string' && accepted.has(resultType);
    }

    /** The handler `_onrequest` dispatches `method` to, middleware included; `undefined` when there is none. */
    private _resolveRequestHandler(method: string, rawRequest: JSONRPCRequest): Dispatch<ContextT> | undefined {
        const base = this._requestHandlers.get(method) ?? this.fallbackRequestHandler;
        if (this._middlewareFor(method).length === 0) return base;
        const exit = middlewareExits.get(this) as MiddlewareExit<ContextT> | undefined;
        if (base !== undefined && exit !== undefined) {
            return (request, ctx) => this._withMiddleware(method, exit(request, ctx, base, rawRequest))(request, ctx);
        }
        return this._withMiddleware(
            method,
            base ??
                (async () => {
                    const error = new ProtocolError(ProtocolErrorCode.MethodNotFound, 'Method not found');
                    noHandlerErrors.add(error);
                    throw error;
                })
        );
    }

    static {
        // Reaches the private extension tier for `useAsExtension`, so no public method is needed.
        addExtensionMiddleware = (protocol, method, middleware) => {
            if (typeof middleware !== 'function') throw new TypeError('use: middleware is required');
            protocol.assertMiddlewareMethod(method);
            protocol._extensionMiddleware.push({ method, middleware });
        };
    }

    /** Throws when middleware on `method` could never run on this side; `Client` and `Server` check. */
    protected assertMiddlewareMethod(_method: string, _hook?: MiddlewareHook): void {}

    /** The middleware for `method`, outermost first: extension middleware (`ctx.use`), then `use()`. */
    private _middlewareFor(method: string): RequestMiddleware<ContextT>[] {
        return [...this._extensionMiddleware, ...this._requestMiddleware]
            .filter(entry => entry.method === method)
            .map(entry => entry.middleware);
    }

    /** `handler` with the middleware for `method` composed around it, outermost first. */
    private _withMiddleware(
        method: string,
        handler: (request: JSONRPCRequest, ctx: ContextT) => Promise<Result>
    ): (request: JSONRPCRequest, ctx: ContextT) => Promise<Result> {
        const stack = this._middlewareFor(method);
        let composed = handler;
        // Wrap innermost first, so the first middleware ends up outermost.
        for (const middleware of stack.toReversed()) {
            const next = composed;
            composed = async (request, ctx) => {
                const before: RequestMeta = { ...request.params?._meta };
                const contextMeta = ctx.mcpReq._meta;
                return middleware(request, ctx, (changed, nextCtx) => {
                    // Tool, prompt and resource callbacks read `_meta` from the context, so it gets the same changes.
                    const after = changed.params?._meta ?? before;
                    const keys = Object.keys({ ...before, ...after }).filter(key => before[key] !== after[key]);
                    if (keys.length === 0 || nextCtx.mcpReq._meta !== contextMeta) return next(changed, nextCtx);
                    const _meta = new Map(Object.entries(contextMeta ?? {}));
                    for (const key of keys) {
                        if (key in after) _meta.set(key, after[key]);
                        else if (key !== 'progressToken') _meta.delete(key);
                    }
                    return next(changed, { ...nextCtx, mcpReq: { ...nextCtx.mcpReq, _meta: Object.fromEntries(_meta) } });
                });
            };
        }
        return composed;
    }

    /**
     * Hook for subclasses to wrap a registered request handler with role-specific
     * validation or behavior (e.g. `Server` validates `tools/call` results, `Client`
     * validates `elicitation/create` mode and result). Runs for both the 2-arg and
     * 3-arg registration paths. The default implementation is identity.
     *
     * Subclasses overriding this hook avoid redeclaring `setRequestHandler`'s overload set.
     */
    protected _wrapHandler(
        _method: string,
        handler: (request: JSONRPCRequest, ctx: ContextT) => Promise<Result>
    ): (request: JSONRPCRequest, ctx: ContextT) => Promise<Result> {
        return handler;
    }

    /**
     * Hook for subclasses to supply the implementation identity the 2026-era
     * encode seam stamps into outbound result `_meta` under
     * `io.modelcontextprotocol/serverInfo` (spec PR #3002: servers SHOULD
     * identify themselves on every response). The default is `undefined` — no
     * stamp. Only `Server` overrides this: the key identifies the software
     * producing a response, and the 2025-era codec never stamps anything
     * regardless (the never-stamp guarantee).
     */
    protected _outboundServerInfo(): Implementation | undefined {
        return undefined;
    }

    /**
     * Removes the request handler for the given method.
     */
    removeRequestHandler(method: RequestMethod | string): void {
        this._requestHandlers.delete(method);
        this._customSchemaRequestMethods.delete(method);
    }

    /**
     * Asserts that a request handler has not already been set for the given method, in preparation for a new one being automatically installed.
     */
    assertCanSetRequestHandler(method: RequestMethod | string): void {
        if (this._requestHandlers.has(method)) {
            throw new Error(`A request handler for ${method} already exists, which would be overridden`);
        }
    }

    /**
     * Registers a handler to invoke when this protocol object receives a notification with the given method.
     *
     * Note that this will replace any previous notification handler for the same method.
     *
     * For spec methods, pass `(method, handler)`; the notification is parsed with the
     * spec schema. For custom (non-spec) methods, pass `(method, schemas, handler)`;
     * `params` are validated against `schemas.params` and the handler receives the
     * parsed params object directly. The raw notification is passed as the second
     * argument; `_meta` is recoverable via `notification.params?._meta` (minus the
     * reserved `io.modelcontextprotocol/*` envelope keys, which the protocol layer
     * lifts out before dispatch).
     */
    setNotificationHandler<M extends NotificationMethod>(
        method: M,
        handler: (notification: NotificationTypeMap[M]) => void | Promise<void>
    ): void;
    setNotificationHandler<P extends StandardSchemaV1>(
        method: string,
        schemas: { params: P },
        handler: (params: StandardSchemaV1.InferOutput<P>, notification: Notification) => void | Promise<void>
    ): void;
    setNotificationHandler(
        method: string,
        schemasOrHandler: { params: StandardSchemaV1 } | ((notification: unknown) => void | Promise<void>),
        maybeHandler?: (params: unknown, notification: Notification) => void | Promise<void>
    ): void {
        if (typeof schemasOrHandler === 'function') {
            if (!isSpecNotificationMethod(method)) {
                throw new TypeError(
                    `'${method}' is not a spec notification method; pass schemas as the second argument to setNotificationHandler().`
                );
            }
            // Dispatch-time schema resolution, same as setRequestHandler: the
            // era serving the message picks the schema.
            this._notificationHandlers.set(method, (notification, codec) => {
                const outcome = codec.validateNotification(method, notification);
                if (!outcome.ok) {
                    if (outcome.reason === 'not-in-era') {
                        // Unreachable: the dispatch era gate drops
                        // era-mismatched spec notifications before any
                        // handler runs.
                        throw new ProtocolError(ProtocolErrorCode.InternalError, `No wire schema for ${method} in the resolved era`);
                    }
                    // Preserves the pre-function-only error surface (parse
                    // threw out of the handler).
                    throw new Error(outcome.message);
                }
                return Promise.resolve(schemasOrHandler(outcome.value));
            });
            return;
        }

        if (!maybeHandler) {
            throw new TypeError('setNotificationHandler: handler is required');
        }
        this._notificationHandlers.set(method, async notification => {
            // `_meta` present-minus-reserved, matching the custom request
            // path (the lift already removed the reserved envelope keys).
            const parsed = await validateStandardSchema(schemasOrHandler.params, { ...notification.params });
            if (!parsed.success) {
                throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Invalid params for notification ${method}: ${parsed.error}`);
            }
            await maybeHandler(parsed.data, notification);
        });
    }

    /**
     * Removes the notification handler for the given method.
     */
    removeNotificationHandler(method: NotificationMethod | string): void {
        this._notificationHandlers.delete(method);
    }
}

/**
 * Schema bundle accepted by {@linkcode Protocol.setRequestHandler | setRequestHandler}'s 3-arg form.
 *
 * `params` is required and validates the inbound `request.params`. `result` is optional;
 * when supplied it types the handler's return value (no runtime validation is performed
 * on the result).
 */
export interface RequestHandlerSchemas<
    P extends StandardSchemaV1 = StandardSchemaV1,
    R extends StandardSchemaV1 | undefined = StandardSchemaV1 | undefined
> {
    params: P;
    result?: R;
}

/** What a custom request handler returns: the output of its `result` schema, or any `Result` when it has none. */
export type InferHandlerResult<R extends StandardSchemaV1 | undefined> = R extends StandardSchemaV1
    ? StandardSchemaV1.InferOutput<R>
    : Result;

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function mergeCapabilities(base: ServerCapabilities, additional: Partial<ServerCapabilities>): ServerCapabilities;
export function mergeCapabilities(base: ClientCapabilities, additional: Partial<ClientCapabilities>): ClientCapabilities;
export function mergeCapabilities<T extends ServerCapabilities | ClientCapabilities>(base: T, additional: Partial<T>): T {
    const result: T = { ...base };
    for (const key in additional) {
        const k = key as keyof T;
        const addValue = additional[k];
        if (addValue === undefined) continue;
        const baseValue = result[k];
        result[k] =
            isPlainObject(baseValue) && isPlainObject(addValue)
                ? ({ ...(baseValue as Record<string, unknown>), ...(addValue as Record<string, unknown>) } as T[typeof k])
                : (addValue as T[typeof k]);
    }
    return result;
}
