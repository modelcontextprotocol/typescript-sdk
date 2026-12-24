import { brandedHasInstance, stampErrorBrands } from './crossBundleBrand';

/**
 * Error codes for SDK errors (local errors that never cross the wire).
 * Unlike {@linkcode ProtocolErrorCode} which uses numeric JSON-RPC codes, `SdkErrorCode` uses
 * descriptive string values for better developer experience.
 *
 * These errors are thrown locally by the SDK and are never serialized as
 * JSON-RPC error responses.
 */
export enum SdkErrorCode {
    // State errors
    /** Transport is not connected */
    NotConnected = 'NOT_CONNECTED',
    /** Transport is already connected */
    AlreadyConnected = 'ALREADY_CONNECTED',
    /** Protocol is not initialized */
    NotInitialized = 'NOT_INITIALIZED',

    // Capability errors
    /** Required capability is not supported by the remote side */
    CapabilityNotSupported = 'CAPABILITY_NOT_SUPPORTED',

    // Transport errors
    /** Request timed out waiting for response */
    RequestTimeout = 'REQUEST_TIMEOUT',
    /**
     * Request was cancelled via an `AbortSignal`. Distinct from
     * {@linkcode SdkErrorCode.RequestTimeout} so callers can tell a deliberate
     * cancellation apart from a real timeout.
     */
    RequestAborted = 'REQUEST_ABORTED',
    /** Connection was closed */
    ConnectionClosed = 'CONNECTION_CLOSED',
    /** Failed to send message */
    SendFailed = 'SEND_FAILED',
    /** Response result failed local schema validation */
    InvalidResult = 'INVALID_RESULT',
    /**
     * The response carried a `resultType` discriminator (protocol revision
     * 2026-07-28) naming a result kind this client cannot consume yet, e.g.
     * `input_required`. The kind is carried in `data.resultType`.
     */
    UnsupportedResultType = 'UNSUPPORTED_RESULT_TYPE',
    /**
     * The multi-round-trip auto-fulfilment driver exhausted its round cap
     * (`inputRequired.maxRounds`) without the server returning a complete
     * result. `data.rounds` carries the cap that was hit and
     * `data.lastResult` carries the last `input_required` payload received
     * (`{ inputRequests, requestState? }`), so callers can inspect or resume
     * the flow manually.
     */
    InputRequiredRoundsExceeded = 'INPUT_REQUIRED_ROUNDS_EXCEEDED',
    /**
     * The auto-aggregating no-`cursor` `listTools()` / `listPrompts()` /
     * `listResources()` / `listResourceTemplates()` walk hit the
     * `ClientOptions.listMaxPages` cap without the server's pagination
     * converging. `data.method` carries the list verb and
     * `data.listMaxPages` the cap that was hit; raise the cap or fall back to
     * explicit per-page `{ cursor }` calls.
     */
    ListPaginationExceeded = 'LIST_PAGINATION_EXCEEDED',
    /**
     * The spec method being sent does not exist on the negotiated protocol
     * version's wire era (e.g. `tasks/get` toward a 2026-07-28 peer, or
     * `server/discover` toward a 2025-era peer). Raised locally, before
     * anything reaches the transport. The method and era are carried in
     * `data.method` / `data.era`.
     */
    MethodNotSupportedByProtocolVersion = 'METHOD_NOT_SUPPORTED_BY_PROTOCOL_VERSION',
    /**
     * Protocol-era negotiation at connect time failed without producing either a
     * usable modern (2026-07-28+) era or a definitive legacy fallback signal —
     * e.g. the negotiation mode forbids falling back (`pin`), the probe hit a
     * network failure, or the server answered the probe with a 5xx (a typed
     * connect error, never an era verdict).
     *
     * Negotiation-phase only: this code is never used once an era is
     * established. Auth walls never carry it: a 401/403 rejecting the probe
     * uses {@linkcode ClientHttpAuthentication} / {@linkcode ClientHttpForbidden}
     * instead, so era-recovery flows keyed on this code (e.g. cached-verdict
     * gateways) can never persist a verdict for an unauthorized exchange.
     */
    EraNegotiationFailed = 'ERA_NEGOTIATION_FAILED',

    // Transport errors
    ClientHttpNotImplemented = 'CLIENT_HTTP_NOT_IMPLEMENTED',
    /**
     * HTTP 401 authentication failure: the transport's re-auth retry still got
     * 401 (`Server returned 401 after re-authentication`), or the version
     * negotiation probe was rejected 401 with no `authProvider` configured
     * (`Version negotiation failed: the server requires authorization (HTTP 401)`).
     * Carried on an {@linkcode SdkHttpError} with `status: 401`.
     */
    ClientHttpAuthentication = 'CLIENT_HTTP_AUTHENTICATION',
    /**
     * HTTP 403 denial: the step-up re-authorization retry limit was reached,
     * or the version negotiation probe was rejected 403
     * (`Version negotiation failed: the server denied access (HTTP 403)`).
     * Carried on an {@linkcode SdkHttpError} with `status: 403`.
     */
    ClientHttpForbidden = 'CLIENT_HTTP_FORBIDDEN',
    ClientHttpUnexpectedContent = 'CLIENT_HTTP_UNEXPECTED_CONTENT',
    ClientHttpFailedToOpenStream = 'CLIENT_HTTP_FAILED_TO_OPEN_STREAM',
    ClientHttpFailedToTerminateSession = 'CLIENT_HTTP_FAILED_TO_TERMINATE_SESSION'
}

/**
 * SDK errors are local errors that never cross the wire.
 * They are distinct from {@linkcode ProtocolError} which represents JSON-RPC protocol errors
 * that are serialized and sent as error responses.
 *
 * @example
 * ```ts source="./sdkErrors.examples.ts#SdkError_basicUsage"
 * try {
 *     // Throwing an SDK error
 *     throw new SdkError(SdkErrorCode.NotConnected, 'Transport is not connected');
 * } catch (error) {
 *     // Checking error type by code
 *     if (error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout) {
 *         // Handle timeout
 *     }
 * }
 * ```
 */
export class SdkError extends Error {
    static {
        Object.defineProperty(this, 'mcpBrand', { value: 'mcp.SdkError' });
    }

    static override [Symbol.hasInstance](value: unknown): boolean {
        return brandedHasInstance(this, value);
    }

    /**
     * Brand-based type guard: equivalent to `value instanceof this`, as an
     * explicit static predicate (the axios/AWS-SDK `isInstance` style). Reads
     * the caller's own brand via `this`, so every branded subclass gets a
     * correctly-scoped guard by inheritance. Must be invoked on the class —
     * in callback position write `v => SdkError.isInstance(v)`, not
     * `.filter(SdkError.isInstance)` (detached calls throw rather than
     * silently matching nothing).
     */
    static isInstance<T extends abstract new (...args: never[]) => unknown>(this: T, value: unknown): value is InstanceType<T> {
        if (typeof this !== 'function') {
            throw new TypeError(
                'isInstance must be called on the class (e.g. `SdkError.isInstance(value)`); for callbacks use `v => SdkError.isInstance(v)`'
            );
        }
        return brandedHasInstance(this, value);
    }

    /**
     * @param code - Stable string code identifying the failure ({@linkcode SdkErrorCode}).
     * @param message - Human-readable description.
     * @param data - Optional structured payload (for example the HTTP status carried by
     * {@linkcode SdkHttpError}). Opaque to the SDK: a `cause` key inside `data` is not
     * promoted to `Error.cause`.
     * @param options - Standard `ErrorOptions`, forwarded to `Error`. Pass the underlying
     * failure as `{ cause }` so it is reachable through the `Error.cause` chain that
     * loggers and error trackers walk.
     */
    constructor(
        public readonly code: SdkErrorCode,
        message: string,
        public readonly data?: unknown,
        options?: ErrorOptions
    ) {
        super(message, options);
        this.name = 'SdkError';
        stampErrorBrands(this, new.target);
    }
}

/**
 * Wrap an `AbortSignal` reason in an `SdkError` for the abort paths
 * (`Protocol.request()`, the client cache/listen guards, the multi-round-trip
 * pacing delay). A reason that is already an `SdkError` passes through
 * untouched, including one built by a foreign bundled copy of the SDK (matched
 * through the cross-bundle brand). Anything else becomes
 * {@linkcode SdkErrorCode.RequestAborted}, so callers can tell a deliberate
 * cancellation apart from a real timeout. The one exception is a `TimeoutError`
 * reason, which only `AbortSignal.timeout()` produces: that is a timeout the
 * caller asked for, so it keeps {@linkcode SdkErrorCode.RequestTimeout}.
 */
export function sdkErrorForAbortReason(reason: unknown): SdkError {
    if (reason instanceof SdkError) {
        return reason;
    }
    const code =
        (reason as { name?: unknown } | null | undefined)?.name === 'TimeoutError'
            ? SdkErrorCode.RequestTimeout
            : SdkErrorCode.RequestAborted;
    return new SdkError(code, String(reason));
}

/**
 * Typed shape for HTTP error data carried by {@linkcode SdkHttpError}.
 */
export interface SdkHttpErrorData {
    status: number;
    statusText?: string;
    [key: string]: unknown;
}

/**
 * An {@linkcode SdkError} subclass for HTTP transport failures.
 *
 * Thrown by the streamable HTTP transport when the server responds with a
 * non-OK status code. Narrows {@linkcode SdkError.data | data} to
 * {@linkcode SdkHttpErrorData} so consumers can inspect the HTTP status
 * without unsafe casting.
 *
 * @example
 * ```ts source="./sdkErrors.examples.ts#SdkHttpError_basicUsage"
 * if (error instanceof SdkHttpError) {
 *     console.log(error.status); // number
 *     console.log(error.statusText); // string | undefined
 * }
 * ```
 */
export class SdkHttpError extends SdkError {
    static {
        Object.defineProperty(this, 'mcpBrand', { value: 'mcp.SdkHttpError' });
    }

    declare readonly data: SdkHttpErrorData;

    /**
     * @param options - Standard `ErrorOptions`, forwarded to `Error` (see {@linkcode SdkError}).
     */
    constructor(code: SdkErrorCode, message: string, data: SdkHttpErrorData, options?: ErrorOptions) {
        super(code, message, data, options);
        this.name = 'SdkHttpError';
    }

    get status(): number {
        return this.data.status;
    }

    get statusText(): string | undefined {
        return this.data.statusText;
    }
}
