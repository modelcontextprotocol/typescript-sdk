/**
 * `createMcpHandler` — the HTTP entry point for serving the 2026-07-28 protocol
 * revision, with old-school stateless 2025-era serving as the default fallback.
 *
 * The entry classifies every inbound HTTP request exactly once (body-primary,
 * via {@linkcode classifyInboundRequest}) and routes it:
 *
 * - Requests carrying the per-request `_meta` envelope are served on the modern
 *   path: a fresh server instance from the consumer's factory, marked as
 *   serving the claimed revision, connected to a single-exchange per-request
 *   transport.
 * - Requests without an envelope claim (including `initialize`, GET/DELETE
 *   session operations, and 2025-era notification POSTs) are legacy traffic.
 *   By default they are served per request through the stateless idiom from
 *   the same factory (`legacy: 'stateless'`); with `legacy: 'reject'` the
 *   endpoint is modern-only strict and answers the documented rejection cells
 *   instead — there is no 2025 serving in that mode.
 *
 * There is no handler-valued `legacy` option: an existing legacy deployment
 * (for example a sessionful streamable HTTP wiring) keeps serving 2025 traffic
 * by routing in user land with {@linkcode isLegacyRequest} — the entry's own
 * classification step, exported as a predicate — in front of a strict
 * (`legacy: 'reject'`) handler.
 *
 * The entry performs no Origin/Host validation (mount the origin/host
 * validation middleware in front of it) and no token verification — `authInfo`
 * is pass-through from the caller and is never derived from request headers.
 */
import type {
    AuthInfo,
    ClientCapabilities,
    Implementation,
    InboundClassificationOutcome,
    InboundHttpRequest,
    InboundLadderRejection,
    InboundLegacyRoute,
    InboundModernRoute,
    RequestId,
    SdkLogger
} from '@modelcontextprotocol/core-internal';
import {
    classifyInboundRequest,
    CLIENT_CAPABILITIES_META_KEY,
    CLIENT_INFO_META_KEY,
    extensionsSettled,
    guardLogger,
    httpStatusForErrorCode,
    isJsonContentType,
    mediaTypeEssence,
    missingClientCapabilities,
    MissingRequiredClientCapabilityError,
    modernOnlyStrictRejection,
    requestMetaOf,
    requiredClientCapabilitiesForRequest,
    scanXMcpHeaderDeclarations,
    SdkError,
    SdkErrorCode,
    setNegotiatedProtocolVersion,
    SUPPORTED_MODERN_PROTOCOL_VERSIONS,
    UnsupportedProtocolVersionError,
    validateMcpParamHeaders,
    validateStandardRequestHeaders
} from '@modelcontextprotocol/core-internal';

import { invoke } from './invoke';
import { createListenRouter, DEFAULT_MAX_SUBSCRIPTIONS } from './listenRouter';
import { McpServer } from './mcp';
import { paramHeaderSchemaFor } from './paramHeaderSources';
import type { PerRequestResponseMode } from './perRequestTransport';
import { DEFAULT_MAX_REQUEST_BODY_SIZE, readRequestBody, requestBodyTooLargeMessage, resolveMaxRequestBodySize } from './requestBody';
import { createScopeChallengeResponse, findScopeChallenge, scopeChallengeResourceMetadataUrl } from './scopeChallenge';
import type { Server } from './server';
import { installModernOnlyHandlers, seedClientIdentityFromEnvelope, serverIdentityOf } from './server';
import type { ServerEventBus, ServerNotifier } from './serverEventBus';
import { createServerNotifier, InMemoryServerEventBus } from './serverEventBus';
import { DEFAULT_SSE_KEEP_ALIVE_MS } from './sseKeepAlive';
import { WebStandardStreamableHTTPServerTransport } from './streamableHttp';
import { isStreamingMethod } from './streamingMethods';

/* ------------------------------------------------------------------------ *
 * Factory and handler types
 * ------------------------------------------------------------------------ */

/**
 * Construction context handed to an {@linkcode McpServerFactory}.
 *
 * Both serving entries call the factory with this context whenever they need
 * a fresh instance: {@linkcode createMcpHandler} once per HTTP request, and
 * `serveStdio` (from `@modelcontextprotocol/server/stdio`) once per
 * connection — plus once for a `server/discover` probe instance that is
 * discarded again if the client falls back to `initialize`.
 *
 * Zero-argument factories remain assignable unchanged; the context exists for
 * factories that vary by principal or era (for example multi-tenant servers
 * keyed off `authInfo`, or a factory that registers extra surface only for one
 * era).
 */
export interface McpRequestContext {
    /**
     * The protocol era the constructed instance will serve: `modern` for
     * 2026-07-28 (per-request envelope) traffic, `legacy` for 2025-era
     * traffic. Under {@linkcode createMcpHandler} a `legacy` instance serves
     * one request through the stateless legacy fallback (the default —
     * `legacy: 'reject'` endpoints are strict and never construct one); under
     * `serveStdio` it serves a connection that opened with the 2025 handshake
     * and stays pinned to that era for its lifetime.
     */
    era: 'legacy' | 'modern';
    /**
     * Validated authentication information passed by the caller of the
     * handler face (pass-through; HTTP only — `serveStdio` never sets it).
     */
    authInfo?: AuthInfo;
    /** The original HTTP request being served, when available (HTTP only — `serveStdio` never sets it). */
    requestInfo?: Request;
}

/**
 * A factory producing a fresh {@linkcode McpServer} (or low-level
 * {@linkcode Server}) instance for one serving unit: one HTTP request under
 * {@linkcode createMcpHandler}, or one connection (or one discarded
 * `server/discover` probe) under `serveStdio`. The same factory backs every
 * era either entry serves — define your tools, resources and prompts once and
 * serve them to both eras.
 */
export type McpServerFactory = (ctx: McpRequestContext) => McpServer | Server | Promise<McpServer | Server>;

/** Caller-provided per-request inputs for {@linkcode McpHttpHandler.fetch} and fetch-shaped legacy handlers ({@linkcode LegacyHttpHandler}). */
export interface McpHandlerRequestOptions {
    /**
     * Validated authentication information for the request. Strictly
     * pass-through: the handler never populates this from request headers and
     * performs no token verification of its own.
     */
    authInfo?: AuthInfo;
    /** A pre-parsed JSON request body (e.g. `req.body` from `express.json()`). */
    parsedBody?: unknown;
}

/**
 * A fetch-shaped handler serving 2025-era traffic: the shape produced by
 * {@linkcode legacyStatelessFallback}, and the shape a hand-wired composition
 * routes legacy requests to (see {@linkcode isLegacyRequest}). It is not a
 * `legacy` option value — the entry's own legacy serving is selected by the
 * `'stateless' | 'reject'` posture only.
 */
export type LegacyHttpHandler = (request: Request, options?: McpHandlerRequestOptions) => Promise<Response>;

/** Options for {@linkcode createMcpHandler}. */
export interface CreateMcpHandlerOptions {
    /**
     * How 2025-era (non-envelope) traffic is served:
     *
     * - `'stateless'` (the default, also when the option is omitted) —
     *   old-school stateless serving: each legacy request is answered by a
     *   fresh instance from the same factory over a streamable HTTP transport
     *   constructed with only `sessionIdGenerator: undefined` (the established
     *   stateless idiom). Because serving is per-request and stateless, GET and
     *   DELETE (2025 session operations) are answered with `405` /
     *   `Method not allowed.`.
     * - `'reject'` — modern-only strict: legacy-classified requests are
     *   rejected with the unsupported-protocol-version error naming the
     *   endpoint's supported revisions (legacy-classified notifications are
     *   acknowledged with `202` and dropped). **There is no 2025 serving in
     *   this mode.**
     *
     * There is no handler-valued option: to keep an existing legacy deployment
     * (for example a sessionful streamable HTTP wiring) serving 2025 traffic
     * next to this entry, route in user land with {@linkcode isLegacyRequest}
     * in front of a `legacy: 'reject'` handler — see that predicate's
     * documentation for the pattern.
     */
    legacy?: 'stateless' | 'reject';
    /** Callback for out-of-band errors and rejected requests (reporting only; it never alters the response). */
    onerror?: (error: Error) => void;
    /** Logger used for SDK diagnostics emitted by the HTTP handler. Defaults to `console`. */
    logger?: SdkLogger;
    /**
     * Response shaping for modern (2026-07-28) request exchanges:
     *
     * - `'auto'` (default) — a single JSON body unless the handler emits a
     *   related message before its result, in which case the response upgrades
     *   to an SSE stream.
     * - `'sse'` — always stream.
     * - `'json'` — never stream. **Mid-call notifications (progress, logging,
     *   any related message emitted before the result) are dropped** — only the
     *   terminal result is delivered. `subscriptions/listen` streams and the
     *   Events extension's `events/stream` streams are always served over SSE
     *   regardless of this setting.
     */
    responseMode?: PerRequestResponseMode;
    /**
     * The change-event bus `subscriptions/listen` streams subscribe to.
     *
     * When omitted, an in-process {@link InMemoryServerEventBus} is created
     * and the returned handler's `notify` sugar publishes onto it.
     * Multi-process deployments supply their own implementation over their
     * pub/sub backend; the same instance can be shared across handlers.
     */
    bus?: ServerEventBus;
    /**
     * Reject a new `subscriptions/listen` with `-32603` 'Subscription limit
     * reached' (in-band, HTTP 200, before the ack) when this many subscription
     * streams are already open on this handler.
     * @default 1024
     */
    maxSubscriptions?: number;
    /**
     * Reject a new `subscriptions/listen` with `-32603` 'Subscription limit
     * reached' (in-band, HTTP 200, before the ack) when this many subscription
     * streams are already open under the same resolved session key (see
     * {@linkcode getSessionId}). Enforced alongside the handler-wide
     * {@linkcode maxSubscriptions} cap; whichever fires first wins and both
     * return the same error. Requires {@linkcode getSessionId} to be
     * configured. {@linkcode createMcpHandler} throws `TypeError` at
     * construction otherwise, since without a resolver the SDK has no safe
     * source for per-session attribution. The value itself must be a positive
     * safe integer; non-finite, non-integer, zero, negative, or fractional
     * values are rejected at construction, since those would silently
     * disable the cap under a `>=` comparison.
     *
     * Scope: per resolved key within one handler instance. This is not a
     * cross-instance, distributed, or per-tenant quota; a client that can
     * mint many identities still consumes the handler-wide
     * {@linkcode maxSubscriptions} cap.
     * @default no per-session cap
     */
    maxSubscriptionsPerSession?: number;
    /**
     * Resolver for the trusted session key used by
     * {@linkcode maxSubscriptionsPerSession} to attribute a
     * `subscriptions/listen` stream to a session bucket. Required when
     * `maxSubscriptionsPerSession` is configured, ignored otherwise.
     *
     * Receives the pass-through {@linkcode McpHandlerRequestOptions} (whose
     * `authInfo` reflects what trusted middleware established) and the inbound
     * `Request`; returns the session key when identity is established,
     * `undefined` when it is not. The SDK does **not** authenticate the
     * returned value: it is used only as a bucketing key for the per-session
     * cap, so the deployment must derive it from a trusted source (for
     * example `authInfo.extra`), never from an unvalidated inbound header
     * forwarded as-is.
     *
     * **Fail-closed contract:** when this resolver returns `undefined` for a
     * listen request, the stream is refused pre-ack with
     * `-32603 'Subscription limit reached'` rather than silently falling back
     * to the handler-wide cap. A misconfigured deployment therefore cannot
     * accidentally appear to be enforcing isolation that was never applied.
     */
    getSessionId?: (options: McpHandlerRequestOptions, request: Request) => string | undefined;
    /**
     * SSE comment-frame keepalive interval for every SSE stream this handler
     * serves, except the Events extension's `events/stream` streams, whose
     * heartbeat notifications keep them alive. In modern `auto` mode it starts
     * after SSE upgrade. Set to `0` to disable.
     * @default 15000
     */
    keepAliveMs?: number;
    /**
     * Upper bound, in bytes, on a POST body the handler reads itself (the
     * classification step and the stateless legacy leg). A body over the bound
     * is answered `413` before anything is parsed or any server instance is
     * created. Not applied to a body supplied as `parsedBody`. Must be a
     * positive number. Hand-wired compositions routing on
     * {@linkcode isLegacyRequest} pass the same value to the predicate.
     * @default 4194304 (4 MiB)
     */
    maxRequestBodySize?: number;
}

/**
 * The handler returned by {@linkcode createMcpHandler}: a web-standard
 * `{ fetch, close, notify, bus }` object — the shape Workers/Bun/Deno expect
 * from `export default`. `fetch` is an arrow-assigned bound property: it can be
 * detached and passed around (`const { fetch } = handler`) without losing its
 * binding.
 *
 * Node frameworks (Express, Fastify, plain `node:http`) wrap the handler once
 * with `toNodeHandler(handler)` from `@modelcontextprotocol/node`.
 */
export interface McpHttpHandler {
    /** Web-standard face: serve one HTTP request and resolve with the response. */
    fetch: (request: Request, options?: McpHandlerRequestOptions) => Promise<Response>;
    /**
     * Tears down the modern leg: aborts in-flight modern exchanges and closes
     * their per-request instances. Legacy serving is unaffected — the
     * stateless fallback is per-request by construction and holds nothing
     * between exchanges.
     */
    close: () => Promise<void>;
    /**
     * Typed publish-side facade over the handler's `subscriptions/listen` bus:
     * each method publishes the corresponding change event to every open
     * subscription stream that opted in to that notification type.
     *
     * Safe to call when no subscription is open (no-op).
     */
    notify: ServerNotifier;
    /**
     * The change-event bus this handler's `subscriptions/listen` streams
     * subscribe to (the supplied `bus` option, or the auto-created in-process
     * default).
     */
    bus: ServerEventBus;
}

/* ------------------------------------------------------------------------ *
 * Shared response helpers
 * ------------------------------------------------------------------------ */

/**
 * The JSON-RPC id to echo on an entry-built error response: the body's `id`
 * when the body is a single JSON-RPC request whose id is a string or number,
 * `null` otherwise. Error responses must carry the id of the request they
 * correspond to whenever it could be read; `null` is reserved for the cases
 * where no single request id is determinable — unparseable bodies, body-less
 * methods, notifications, posted responses and batch arrays.
 */
function echoableRequestId(body: unknown): RequestId | null {
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        return null;
    }
    const { method, id } = body as { method?: unknown; id?: unknown };
    if (typeof method !== 'string') {
        return null;
    }
    return typeof id === 'string' || typeof id === 'number' ? id : null;
}

function jsonRpcErrorResponse(httpStatus: number, code: number, message: string, data?: unknown, id: RequestId | null = null): Response {
    return Response.json(
        {
            jsonrpc: '2.0',
            error: { code, message, ...(data !== undefined && { data }) },
            id
        },
        // This entry serves POST only, so every 405 it answers names POST (RFC 9110 §15.5.6).
        { status: httpStatus, ...(httpStatus === 405 && { headers: { Allow: 'POST' } }) }
    );
}

function rejectionResponse(rejection: InboundLadderRejection, id: RequestId | null = null): Response {
    return jsonRpcErrorResponse(rejection.httpStatus, rejection.code, rejection.message, rejection.data, id);
}

function toError(value: unknown): Error {
    return value instanceof Error ? value : new Error(String(value));
}

function internalServerErrorResponse(id: RequestId | null = null): Response {
    return jsonRpcErrorResponse(500, -32_603, 'Internal server error', undefined, id);
}

/** Throws when the factory returned an instance that is still connected to another exchange. */
function assertNotServing(server: Server): void {
    if (server.transport !== undefined) {
        throw new Error('The factory returned an instance that is still serving another request. Return a new instance for each request.');
    }
}

/* ------------------------------------------------------------------------ *
 * The default legacy fallback
 * ------------------------------------------------------------------------ */

/**
 * The entry's default legacy serving (`legacy: 'stateless'`): per-request
 * stateless serving of 2025-era traffic using the same factory as the modern
 * path. Exported as a standalone building block for hand-wired compositions
 * (for example mounting legacy stateless serving on its own route next to a
 * strict modern endpoint).
 *
 * Each POST is served by a fresh instance from the factory connected to a
 * fresh streamable HTTP transport constructed with only
 * `sessionIdGenerator: undefined` — the established stateless idiom, unchanged.
 * Because serving is per-request and stateless, GET and DELETE (2025 session
 * operations) are answered with `405` / `Method not allowed.`, exactly like the
 * canonical stateless example.
 *
 * The optional `onerror` callback receives factory and serving failures on
 * this leg (reporting only — the response stays the 500 internal-error body).
 * The entry passes its own `onerror` here when expanding the default, so
 * legacy-leg failures are never silently swallowed.
 */
function createLegacyStatelessFallback(
    factory: McpServerFactory,
    onerror?: (error: Error) => void,
    keepAliveMs?: number,
    maxRequestBodySize?: number
): LegacyHttpHandler {
    return async (request, options) => {
        if (request.method.toUpperCase() !== 'POST') {
            return jsonRpcErrorResponse(405, -32_000, 'Method not allowed.');
        }
        try {
            const product = await factory({
                era: 'legacy',
                ...(options?.authInfo !== undefined && { authInfo: options.authInfo }),
                requestInfo: request
            });
            const transport = new WebStandardStreamableHTTPServerTransport({
                sessionIdGenerator: undefined,
                ...(keepAliveMs !== undefined && { keepAliveMs }),
                ...(maxRequestBodySize !== undefined && { maxRequestBodySize })
            });
            await product.connect(transport);

            const teardown = () => {
                void transport.close().catch(() => {});
                void product.close().catch(() => {});
            };
            // Tear the per-request pair down when the client goes away before
            // the exchange completes.
            request.signal?.addEventListener('abort', teardown, { once: true });

            const response = await transport.handleRequest(request, {
                ...(options?.authInfo !== undefined && { authInfo: options.authInfo }),
                ...(options?.parsedBody !== undefined && { parsedBody: options.parsedBody })
            });
            if (response.body === null || mediaTypeEssence(response.headers.get('content-type')) !== 'text/event-stream') {
                // Non-streaming exchange (a buffered JSON body or a body-less
                // ack): the response is complete, release the pair now.
                teardown();
                return response;
            }
            // Streaming exchange: the legacy transport answers request-bearing
            // POSTs over SSE, so the exchange is only over once the stream has
            // been fully delivered. Wrap the body so the pair is torn down on
            // completion, on a producer error, or when the consumer abandons
            // the stream — the fetch-world analog of the canonical stateless
            // example's close-on-response-end.
            const reader = response.body.getReader();
            let toreDown = false;
            const completeExchange = () => {
                if (!toreDown) {
                    toreDown = true;
                    teardown();
                }
            };
            const monitoredBody = new ReadableStream<Uint8Array>({
                pull: async controller => {
                    try {
                        const { done, value } = await reader.read();
                        if (done) {
                            completeExchange();
                            controller.close();
                            return;
                        }
                        if (value !== undefined) {
                            controller.enqueue(value);
                        }
                    } catch (error) {
                        completeExchange();
                        controller.error(error);
                    }
                },
                cancel: reason => {
                    completeExchange();
                    return reader.cancel(reason).catch(() => {});
                }
            });
            return new Response(monitoredBody, {
                status: response.status,
                statusText: response.statusText,
                headers: response.headers
            });
        } catch (error) {
            try {
                onerror?.(toError(error));
            } catch {
                // Reporting must never alter the response.
            }
            return internalServerErrorResponse(echoableRequestId(options?.parsedBody));
        }
    };
}

/** Options for {@linkcode legacyStatelessFallback}. */
export interface LegacyStatelessFallbackOptions {
    /**
     * Upper bound, in bytes, on a POST body the leg reads itself (not applied
     * to a body supplied as `parsedBody`). Must be a positive number.
     * @default 4194304 (4 MiB)
     */
    maxRequestBodySize?: number;
}

export function legacyStatelessFallback(
    factory: McpServerFactory,
    onerror?: (error: Error) => void,
    options?: LegacyStatelessFallbackOptions
): LegacyHttpHandler {
    return createLegacyStatelessFallback(factory, onerror, undefined, resolveMaxRequestBodySize(options?.maxRequestBodySize));
}

/* ------------------------------------------------------------------------ *
 * The entry's classification step (shared with isLegacyRequest)
 * ------------------------------------------------------------------------ */

/**
 * Read the SEP-2243 standard request headers off the inbound request.
 *
 * Both halves of the standard-header story need them — the body-primary
 * classifier for its cross-check cells, and
 * {@linkcode validateStandardRequestHeaders} for the presence half — and a
 * header read at one site but not the other is precisely how a required header
 * goes unenforced: that divergence is what let a modern POST omitting
 * `MCP-Protocol-Version` be served. Read them here once so a header added to
 * {@linkcode InboundHttpRequest} reaches both sites together.
 */
function standardHeadersOf(request: Request): Omit<InboundHttpRequest, 'httpMethod' | 'body'> {
    return {
        protocolVersionHeader: request.headers.get('mcp-protocol-version') ?? undefined,
        mcpMethodHeader: request.headers.get('mcp-method') ?? undefined,
        mcpNameHeader: request.headers.get('mcp-name') ?? undefined
    };
}

/** The outcome of the entry's classification step for one inbound HTTP request. */
type EntryClassification =
    /** The body bytes could not be read at all (a failing stream, not malformed JSON). */
    | { step: 'unreadable-body' }
    /** A POST body over the size limit; nothing past the limit was read. */
    | { step: 'body-too-large' }
    /** A POST with an empty or non-JSON body: nothing to classify, so there is no envelope claim. */
    | { step: 'no-json-body'; forwardRequest: Request }
    /** A classifiable request, with the classifier's routing outcome. */
    | { step: 'classified'; outcome: InboundClassificationOutcome; body: unknown; parsedBody: unknown; forwardRequest: Request };

/**
 * The entry's classification step: read the request body exactly once (unless
 * a pre-parsed body is supplied) and classify the request with
 * {@linkcode classifyInboundRequest}. This is the single code path behind both
 * {@linkcode createMcpHandler}'s routing and the exported
 * {@linkcode isLegacyRequest} predicate, so the two can never disagree.
 *
 * Pass `needsForward: false` when the caller never reads `forwardRequest` —
 * the body-preserving clone is then skipped and `forwardRequest` is the
 * (consumed) input request.
 */
async function classifyEntryRequest(
    request: Request,
    providedParsedBody?: unknown,
    needsForward = true,
    maxRequestBodySize: number = DEFAULT_MAX_REQUEST_BODY_SIZE
): Promise<EntryClassification> {
    const httpMethod = request.method.toUpperCase();

    let body: unknown;
    let parsedBody = providedParsedBody;
    let forwardRequest = request;
    let unparseable = false;

    if (httpMethod === 'POST') {
        if (parsedBody === undefined) {
            // Read the body exactly once for classification, keeping an unread
            // copy of the original bytes for the legacy leg (web-standard
            // request bodies are single-use) when the caller needs it.
            if (needsForward) {
                forwardRequest = request.clone();
            }
            let bodyText: string;
            try {
                const read = await readRequestBody(request, maxRequestBodySize);
                if (read.tooLarge) {
                    return { step: 'body-too-large' };
                }
                bodyText = read.text;
            } catch {
                return { step: 'unreadable-body' };
            }
            try {
                body = bodyText.length === 0 ? undefined : JSON.parse(bodyText);
            } catch {
                unparseable = true;
            }
            if (!unparseable && body !== undefined) {
                parsedBody = body;
            }
        } else {
            body = parsedBody;
        }

        if (unparseable || body === undefined) {
            return { step: 'no-json-body', forwardRequest };
        }
    }

    const outcome = classifyInboundRequest({
        httpMethod,
        ...standardHeadersOf(request),
        ...(body !== undefined && { body })
    });
    return { step: 'classified', outcome, body, parsedBody, forwardRequest };
}

// Cancels a request body nobody has read, so a long-lived exchange keeps none of its queued bytes; a failed cancel is ignored.
function cancelUnreadBody(request: Request): void {
    try {
        if (request.body !== null && !request.bodyUsed) request.body.cancel().catch(() => {});
    } catch {
        // A body that cannot be cancelled is left as it is.
    }
}

/** Options for {@linkcode isLegacyRequest}. */
export interface IsLegacyRequestOptions {
    /**
     * The same `maxRequestBodySize` the handler the predicate routes for was
     * created with, so the two read the body under one bound (a body over it
     * classifies `false`; the modern handler answers `413`).
     * @default 4194304 (4 MiB)
     */
    maxRequestBodySize?: number;
}

/**
 * Whether {@linkcode createMcpHandler} would route this request to its legacy
 * (2025-era) serving rather than the modern (2026-07-28) path.
 *
 * Call it with just the request: `await isLegacyRequest(request)`. For a
 * `POST` the body is read from an internal clone, so the request you pass
 * stays fully readable for whichever handler you route it to — no second
 * argument is needed. (In a Node `(req, res)` handler, build that `Request`
 * with `toWebRequest(req)` from `@modelcontextprotocol/node`; behind a body
 * parser, which has already drained the Node stream, build it as
 * `toWebRequest(req, req.body)` so the bytes come from the parsed body —
 * either way the predicate still takes just the request.) The optional
 * `parsedBody` is a perf escape hatch for a body you already hold parsed:
 * pass it and the predicate classifies from the value directly, reading and
 * cloning nothing. It is needed, not just faster, when the request's own
 * body was already read — the internal clone is then impossible (cloning a
 * used body throws a `TypeError`), so such a single-argument call rejects
 * instead of guessing.
 *
 * This is the entry's own classification step exported as a predicate — it
 * runs exactly the code `createMcpHandler` runs to make the routing decision,
 * not a re-implementation — so a hand-wired composition that branches on it
 * can never disagree with the entry. It is classification only: hand-wired
 * compositions must validate Content-Type themselves (415 for POSTs whose
 * media type is not `application/json`, via {@linkcode isJsonContentType})
 * before dispatching either leg — routing the legacy leg into the SDK
 * transports gets their built-in check, but a custom modern leg has none. Use it to keep an existing legacy
 * deployment (for example a sessionful streamable HTTP wiring) serving 2025
 * traffic next to a strict modern endpoint, now that the entry has no
 * handler-valued `legacy` option:
 *
 * ```ts
 * import { createMcpHandler, isLegacyRequest } from '@modelcontextprotocol/server';
 *
 * const modern = createMcpHandler(factory, { legacy: 'reject' });
 *
 * export default {
 *     async fetch(request: Request): Promise<Response> {
 *         if (await isLegacyRequest(request)) {
 *             // e.g. an existing sessionful WebStandardStreamableHTTPServerTransport wiring
 *             return myExistingLegacyHandler(request);
 *         }
 *         return modern.fetch(request);
 *     }
 * };
 * ```
 *
 * Semantics (identical to the entry's routing):
 *
 * - Returns `true` only for requests with no per-request `_meta` envelope
 *   claim: claim-less POSTs (including the `initialize` handshake and 2025-era
 *   notification POSTs without a modern protocol-version header), body-less
 *   GET/DELETE session operations, all-legacy JSON-RPC batch arrays, posted
 *   JSON-RPC responses, and POSTs whose body is empty or not valid JSON.
 * - Returns `false` for everything the modern path answers, including its
 *   validation-ladder rejections: a request carrying the envelope claim (even
 *   one naming a revision the endpoint does not serve — the modern path
 *   answers it with the unsupported-protocol-version error), a malformed
 *   envelope behind a present claim (answered `-32602`), a request whose
 *   `MCP-Protocol-Version` header names a modern revision but that lacks the
 *   envelope (`-32602`), header/body mismatches (`-32020`), and a POST body
 *   over the size limit (413). Consumers
 *   routing on the predicate must send `false` traffic to the modern handler,
 *   never to a legacy handler — the modern path owns those error answers.
 * - `server/discover` probes sent by negotiating clients always carry the
 *   envelope claim, so they are never legacy; a hand-built claim-less POST to
 *   a method named `server/discover` has no claim and classifies legacy,
 *   exactly as the entry itself routes it.
 */
export async function isLegacyRequest(request: Request, parsedBody?: unknown, options?: IsLegacyRequestOptions): Promise<boolean> {
    const maxRequestBodySize = resolveMaxRequestBodySize(options?.maxRequestBodySize);
    // Classify a clone so the caller's request body stays readable; with a
    // pre-parsed body (or a body-less method) nothing is read and no clone is
    // needed. The predicate never reads forwardRequest, so the classification
    // step's own forwarding clone is skipped.
    const probe = parsedBody === undefined && request.method.toUpperCase() === 'POST' ? request.clone() : request;
    const classified = await classifyEntryRequest(probe, parsedBody, false, maxRequestBodySize);
    return classified.step === 'no-json-body' || (classified.step === 'classified' && classified.outcome.kind === 'legacy');
}

/* ------------------------------------------------------------------------ *
 * The entry
 * ------------------------------------------------------------------------ */

/**
 * Creates an HTTP handler that serves the 2026-07-28 protocol revision from a
 * per-request server factory and, by default, falls back to old-school
 * stateless serving for 2025-era traffic. Pass `legacy: 'reject'` for a
 * modern-only strict endpoint.
 *
 * Mounting: `handler.fetch` is the web-standard face (Cloudflare Workers,
 * Deno, Bun, Hono's `c.req.raw`); for Express/Fastify/plain `node:http`, wrap
 * the handler once with `toNodeHandler(handler)` from
 * `@modelcontextprotocol/node`. When mounting bare on a fetch-native runtime,
 * put Origin/Host validation in front of the handler — the entry itself is
 * deliberately validation-free:
 *
 * ```ts
 * import { hostHeaderValidationResponse, originValidationResponse, localhostAllowedHostnames, localhostAllowedOrigins } from '@modelcontextprotocol/server';
 *
 * export default {
 *     async fetch(request: Request): Promise<Response> {
 *         const rejected =
 *             hostHeaderValidationResponse(request, localhostAllowedHostnames()) ??
 *             originValidationResponse(request, localhostAllowedOrigins());
 *         return rejected ?? handler.fetch(request);
 *     }
 * };
 * ```
 *
 * Use ONE factory for both legs: the same tools/resources/prompts definition
 * backs the modern path and the stateless legacy fallback, so the two eras can
 * never drift apart. To keep an existing legacy deployment (for example a
 * sessionful streamable HTTP wiring) serving 2025 traffic instead of the
 * stateless fallback, route in user land with {@linkcode isLegacyRequest} in
 * front of a strict handler — see that predicate's documentation for the
 * pattern. Power users composing transport-neutral routing can also use the
 * exported building blocks directly: {@linkcode classifyInboundRequest} for
 * the era decision and `PerRequestHTTPServerTransport` for single-exchange
 * serving — such compositions must reject POSTs whose Content-Type media type
 * is not `application/json` (415) before parsing the body, using
 * {@linkcode isJsonContentType}; neither building block performs this
 * validation itself.
 *
 * The entry performs no token verification: `authInfo` given to `fetch` is
 * passed through to handlers and the factory as-is and is never derived from
 * request headers.
 */
export function createMcpHandler(factory: McpServerFactory, options: CreateMcpHandlerOptions = {}): McpHttpHandler {
    const { legacy, onerror, responseMode } = options;
    const logger = guardLogger(options.logger);
    const maxRequestBodySize = resolveMaxRequestBodySize(options.maxRequestBodySize);

    // Construction-time guard for JavaScript callers passing a handler as the
    // legacy value: the option only selects a posture ('stateless' | 'reject').
    // Failing loudly here beats silently treating the handler as the default.
    if (typeof legacy === 'function') {
        throw new TypeError(
            "The 'legacy' option only accepts 'stateless' or 'reject', not a handler function. To serve 2025-era traffic with your own " +
                "handler, route in user land with the exported isLegacyRequest(request) predicate in front of a strict (legacy: 'reject') handler."
        );
    }

    // Fail-closed configuration guard: per-session attribution has no safe
    // default source. If the cap is set without a resolver, there is no honest
    // way to bucket a listen request. Reading `Mcp-Session-Id` off raw headers
    // would claim isolation the SDK cannot vouch for. Reject at construction.
    if (options.maxSubscriptionsPerSession !== undefined && options.getSessionId === undefined) {
        throw new TypeError(
            "The 'maxSubscriptionsPerSession' option requires a 'getSessionId' resolver to supply the trusted session key. " +
                'Without a resolver the SDK has no safe source for per-session attribution. The entry does not authenticate inbound headers.'
        );
    }
    // Value guard: a non-finite, non-integer, zero, negative, or fractional
    // cap would silently disable the per-session limit under a `>=` comparison
    // (`sessionOpen.size >= NaN` and `>= Infinity` are false forever;
    // `>= 0` fires on the first stream and makes the feature a boolean toggle;
    // fractional values do the same). For a fail-closed resource guard,
    // reject at construction rather than appear to enforce a cap that cannot fire.
    if (
        options.maxSubscriptionsPerSession !== undefined &&
        (!Number.isSafeInteger(options.maxSubscriptionsPerSession) || options.maxSubscriptionsPerSession <= 0)
    ) {
        throw new TypeError(
            "The 'maxSubscriptionsPerSession' option must be a positive safe integer. " +
                'Non-finite, non-integer, zero, negative, and fractional values silently disable the cap and are rejected at construction.'
        );
    }

    /** Modern per-request instances with an exchange still in flight (close() tears these down). */
    const inflight = new Set<Server>();
    let closed = false;

    const reportError = (error: Error) => {
        try {
            onerror?.(error);
        } catch {
            // Reporting must never alter the response.
        }
    };

    const bus: ServerEventBus = options.bus ?? new InMemoryServerEventBus(reportError);
    const notify = createServerNotifier(bus);
    const listenRouter = createListenRouter({
        bus,
        maxSubscriptions: options.maxSubscriptions ?? DEFAULT_MAX_SUBSCRIPTIONS,
        ...(options.maxSubscriptionsPerSession !== undefined && { maxSubscriptionsPerSession: options.maxSubscriptionsPerSession }),
        keepAliveMs: options.keepAliveMs ?? DEFAULT_SSE_KEEP_ALIVE_MS,
        onerror: reportError
    });
    if (responseMode === 'json') {
        logger.warn?.(
            "responseMode: 'json' drops mid-call notifications. subscriptions/listen and events/stream are always streamed regardless; " +
                'other notifications emitted before a result are dropped.'
        );
    }

    // The default posture is the stateless fallback; 'reject' is the only way
    // to turn legacy serving off (modern-only strict).
    const legacyHandler: LegacyHttpHandler | undefined =
        legacy === 'reject' ? undefined : createLegacyStatelessFallback(factory, reportError, options.keepAliveMs, maxRequestBodySize);

    async function serveModern(
        route: InboundModernRoute,
        request: Request,
        requestOptions: McpHandlerRequestOptions | undefined,
        authInfo: AuthInfo | undefined,
        forwardRequest: Request
    ): Promise<Response> {
        const claimedRevision = route.classification.revision;
        if (claimedRevision === undefined || !SUPPORTED_MODERN_PROTOCOL_VERSIONS.includes(claimedRevision)) {
            // The claim names a revision this endpoint does not serve (an
            // unknown future revision, or a 2025-era revision delivered via the
            // envelope mechanism).
            const error = new UnsupportedProtocolVersionError({
                supported: [...SUPPORTED_MODERN_PROTOCOL_VERSIONS],
                requested: claimedRevision ?? 'unknown'
            });
            reportError(error);
            return jsonRpcErrorResponse(400, error.code, error.message, error.data, echoableRequestId(route.message));
        }

        // SEP-2243 standard-header presence (`MCP-Protocol-Version`,
        // `Mcp-Method`) and `Mcp-Name` cross-check
        // (`standard-header-validation` rung; the `MCP-Protocol-Version` and
        // `Mcp-Method` *mismatch* cells are already answered inside
        // `classifyInboundRequest` on the edge `era-classification` rung,
        // which only cross-checks a protocol-version header that is present).
        // Evaluated after the supported-revision
        // gate so an envelope naming a revision this endpoint does not serve
        // is still answered with `-32022` (the supported list is the more
        // useful answer to a client speaking the wrong revision); evaluated
        // before the capability gate, the factory call, and the
        // `Mcp-Param-*` rung so a request that fails several rungs is
        // answered by the standard-header rung first.
        const stdHeaderRejection = validateStandardRequestHeaders({ httpMethod: request.method, ...standardHeadersOf(request) }, route);
        if (stdHeaderRejection !== undefined) {
            reportError(new Error(`Rejected inbound request (${stdHeaderRejection.cell}): ${stdHeaderRejection.message}`));
            return rejectionResponse(stdHeaderRejection, echoableRequestId(route.message));
        }

        const meta = route.messageKind === 'request' ? requestMetaOf(route.message.params) : undefined;
        const declaredClientCapabilities = meta?.[CLIENT_CAPABILITIES_META_KEY] as ClientCapabilities | undefined;

        // Pre-dispatch capability gate: a request to a method whose processing
        // structurally requires a client capability the request's validated
        // envelope did not declare is refused here, before any instance is
        // constructed or dispatched. Answering at the entry short-circuits
        // before factory construction and pins the spec-mandated HTTP 400 for
        // this error unconditionally; a handler-time -32021 (the
        // input_required gate) also maps to 400 at the per-request transport,
        // but only while no response has been committed.
        if (route.messageKind === 'request') {
            const required = requiredClientCapabilitiesForRequest(route.message.method);
            if (required !== undefined) {
                const missing = missingClientCapabilities(required, declaredClientCapabilities);
                if (missing !== undefined) {
                    const error = new MissingRequiredClientCapabilityError({ requiredCapabilities: missing });
                    reportError(error);
                    return jsonRpcErrorResponse(
                        httpStatusForErrorCode(error.code, 'ladder'),
                        error.code,
                        error.message,
                        error.data,
                        route.message.id
                    );
                }
            }
        }

        const product = await factory({
            era: 'modern',
            ...(authInfo !== undefined && { authInfo }),
            requestInfo: request
        });
        const server = product instanceof McpServer ? product.server : product;
        // The checks below read the instance, so async extension setups must have finished.
        await extensionsSettled(server);
        assertNotServing(server);

        // Entry-handled `subscriptions/listen`: the router owns ack-first /
        // per-stream filtering / subscription-id stamping / keepalive /
        // capacity / teardown. The factory IS constructed for listen — to read
        // the instance's declared capabilities only, so the acknowledged
        // filter reflects what the server can actually deliver. Unlike the
        // discover path (which connects via the per-request transport and tears
        // down with it), the probe instance is never connected: capabilities
        // are read off the unconnected instance and it is closed immediately.
        // Authorization the consumer performs inside the factory therefore DOES
        // see listen requests, although token verification still belongs at the
        // middleware layer mounted in front of this entry.
        if (route.messageKind === 'request' && route.message.method === 'subscriptions/listen') {
            const capabilities = server.getCapabilities();
            const serverInfo = serverIdentityOf(server);
            void product.close().catch(reportError);
            // Resolve the per-session bucketing key through the caller-supplied
            // getSessionId only when the per-session cap is actually configured.
            // The resolver is documented as ignored otherwise, so skipping it
            // avoids a user-supplied throw turning an otherwise valid listen
            // into a 500. Deployments decide the trust source for identity
            // (typically a field stamped onto authInfo by their auth
            // middleware); the SDK never derives the key from request headers
            // directly. Construction already rejected the "cap configured but
            // resolver missing" misconfiguration.
            const sessionId =
                options.maxSubscriptionsPerSession === undefined ? undefined : options.getSessionId?.(requestOptions ?? {}, request);
            return listenRouter.serve(route.message, request.signal, capabilities, serverInfo, sessionId);
        }

        // SEP-2243 `Mcp-Param-*` server-side validation (pre-dispatch ladder
        // rung): look up the JSON inputSchema that `params.name` names on the
        // just-produced instance (for a `tools/call` the named tool's; for
        // another method the one an extension registered a lookup for, see
        // `paramHeaderSources.ts`) and compare every `x-mcp-header`
        // declaration against the request's `Mcp-Param-{Name}` headers and the
        // body `arguments`. A mismatch (or a missing header for a present body
        // value, or an invalid Base64 sentinel) emits the same `400` /
        // `-32020` (`HeaderMismatch`) shape the edge cross-checks use. Only
        // applied when the factory returns an `McpServer` (the registry is the
        // schema source); a low-level `Server` factory has no registry, so
        // there is nothing to validate against.
        if (route.messageKind === 'request' && product instanceof McpServer) {
            const { method } = route.message;
            const callParams = route.message.params as { name?: string; arguments?: Record<string, unknown> } | undefined;
            const name = typeof callParams?.name === 'string' ? callParams.name : undefined;
            const inputSchema =
                name === undefined
                    ? undefined
                    : method === 'tools/call'
                      ? product.toolInputSchemaJson(name)
                      : paramHeaderSchemaFor(product, method, name);
            if (inputSchema !== undefined) {
                const scan = scanXMcpHeaderDeclarations(inputSchema);
                // A schema that is invalid only for a `number`-typed declaration is still checked.
                if (scan.declarations !== undefined && scan.declarations.length > 0) {
                    const rejection = validateMcpParamHeaders(scan.declarations, callParams?.arguments, request.headers);
                    if (rejection !== undefined) {
                        void product.close().catch(reportError);
                        reportError(new Error(`Rejected inbound request (${rejection.cell}): ${rejection.message}`));
                        return rejectionResponse(rejection, route.message.id);
                    }
                }
            }
        }

        // Run scope preflight after Mcp-Param headers have been checked against
        // the body. Active whenever the factory's instance registers a
        // per-primitive scopeChallenge callback — no handler-level
        // configuration exists: the challenge's resource_metadata parameter is
        // derived from the verified AuthInfo (stamped by the bearer-auth gate,
        // or the token's RFC 8707 resource identifier) and omitted otherwise.
        if (route.messageKind === 'request' && product instanceof McpServer) {
            try {
                const challenge = await findScopeChallenge([route.message], authInfo, context => product.resolveScopeChallenge(context));
                if (challenge !== undefined) {
                    void product.close().catch(reportError);
                    return createScopeChallengeResponse(challenge, scopeChallengeResourceMetadataUrl(authInfo));
                }
            } catch (error) {
                void product.close().catch(reportError);
                reportError(toError(error));
                return internalServerErrorResponse(route.message.id);
            }
        }

        // Checked again after the awaits above, before anything is written to the instance.
        assertNotServing(server);

        // Era-write at instance binding, then modern-only handler installation —
        // both before the instance is connected to the per-request transport.
        setNegotiatedProtocolVersion(server, claimedRevision);
        installModernOnlyHandlers(server, SUPPORTED_MODERN_PROTOCOL_VERSIONS);

        if (meta !== undefined) {
            seedClientIdentityFromEnvelope(server, {
                clientInfo: meta[CLIENT_INFO_META_KEY] as Implementation | undefined,
                clientCapabilities: declaredClientCapabilities
            });
        }

        // Track the instance until its exchange tears down so close() can abort it.
        const previousOnClose = server.onclose;
        inflight.add(server);
        const onExchangeClose = () => {
            inflight.delete(server);
            // Restore by identity so a handler installed during the exchange is kept.
            if (server.onclose === onExchangeClose) {
                server.onclose = previousOnClose;
            }
            previousOnClose?.();
        };
        server.onclose = onExchangeClose;

        // A method the instance marks as streaming (`events/stream`) upgrades to SSE even under 'json'.
        const streaming = isStreamingMethod(server, route.message.method);
        const exchangeMode = responseMode === 'json' && streaming ? 'auto' : responseMode;
        // Its own heartbeat notifications keep a marked stream alive, so it gets no SSE comment keepalive (SEP-3415 §Push).
        const keepAliveMs = streaming ? 0 : options.keepAliveMs;
        // A marked stream keeps its Request while open, so the bodies nobody reads (the Request's own beside `parsedBody`, the forward clone) are cancelled.
        if (streaming) {
            cancelUnreadBody(request);
            cancelUnreadBody(forwardRequest);
        }
        try {
            const response = await invoke(product, route.message, {
                classification: route.classification,
                request,
                ...(authInfo !== undefined && { authInfo }),
                ...(exchangeMode !== undefined && { responseMode: exchangeMode }),
                ...(keepAliveMs !== undefined && { keepAliveMs })
            });
            if (route.messageKind === 'notification') {
                // Notification exchanges have no terminal response to ride the
                // transport's auto-close, so release the per-request instance here.
                queueMicrotask(() => void server.close().catch(() => {}));
            }
            return response;
        } catch (error) {
            if (error instanceof SdkError && error.code === SdkErrorCode.ConnectionClosed) {
                // The client went away before a response existed; there is
                // nobody left to answer.
                return new Response(null, { status: 499 });
            }
            // No terminal response will ride the transport's close chain after a
            // failure here: close the per-request instance explicitly and drop it
            // from the in-flight set so repeated failures cannot accumulate
            // connected instances until handler.close().
            await server.close().catch(() => {});
            inflight.delete(server);
            reportError(toError(error));
            return internalServerErrorResponse(echoableRequestId(route.message));
        }
    }

    async function serveLegacyRoute(
        route: InboundLegacyRoute,
        forwardRequest: Request,
        authInfo: AuthInfo | undefined,
        parsedBody: unknown
    ): Promise<Response> {
        if (legacyHandler !== undefined) {
            return legacyHandler(forwardRequest, {
                ...(authInfo !== undefined && { authInfo }),
                ...(parsedBody !== undefined && { parsedBody })
            });
        }
        const strict = modernOnlyStrictRejection(route, SUPPORTED_MODERN_PROTOCOL_VERSIONS);
        if (strict === undefined) {
            // Legacy-classified notification on a modern-only endpoint:
            // acknowledged and dropped, never dispatched.
            return new Response(null, { status: 202 });
        }
        reportError(new Error(`Rejected 2025-era request on a modern-only endpoint (${strict.cell}): ${strict.message}`));
        return rejectionResponse(strict, echoableRequestId(parsedBody));
    }

    async function handle(request: Request, requestOptions?: McpHandlerRequestOptions): Promise<Response> {
        const authInfo = requestOptions?.authInfo;

        // Content-Type check, answered before the body is read (parsed media
        // type — see isJsonContentType). Load-bearing for the modern leg,
        // whose ladder does not inspect Content-Type; the legacy transport
        // keeps its own check for hand-wired use, so via this entry a
        // doubly-invalid request answers 415 here before the transport's 406
        // Accept check would.
        if (request.method.toUpperCase() === 'POST' && !isJsonContentType(request.headers.get('content-type'))) {
            reportError(new Error('Unsupported Media Type: Content-Type must be application/json'));
            return jsonRpcErrorResponse(415, -32_000, 'Unsupported Media Type: Content-Type must be application/json');
        }

        const classified = await classifyEntryRequest(request, requestOptions?.parsedBody, true, maxRequestBodySize);

        if (classified.step === 'unreadable-body') {
            return jsonRpcErrorResponse(400, -32_700, 'Parse error: the request body could not be read');
        }
        if (classified.step === 'body-too-large') {
            return jsonRpcErrorResponse(413, -32_000, requestBodyTooLargeMessage(maxRequestBodySize));
        }
        if (classified.step === 'no-json-body') {
            // No JSON body to classify: there is no envelope claim, so this is
            // legacy traffic when legacy serving is configured (the legacy leg
            // answers its own parse error, unchanged), and a parse error
            // otherwise.
            if (legacyHandler !== undefined) {
                return legacyHandler(classified.forwardRequest, { ...(authInfo !== undefined && { authInfo }) });
            }
            return jsonRpcErrorResponse(400, -32_700, 'Parse error: the request body is not valid JSON');
        }

        const { outcome, body, parsedBody, forwardRequest } = classified;
        try {
            switch (outcome.kind) {
                case 'reject': {
                    reportError(new Error(`Rejected inbound request (${outcome.cell}): ${outcome.message}`));
                    return rejectionResponse(outcome, echoableRequestId(body));
                }
                case 'modern': {
                    return await serveModern(outcome, request, requestOptions, authInfo, forwardRequest);
                }
                case 'legacy': {
                    return await serveLegacyRoute(outcome, forwardRequest, authInfo, parsedBody);
                }
            }
        } catch (error) {
            // Entry-internal failure while serving a classified request (a
            // throwing factory or a failed connect, on either leg): the parsed
            // body is in scope here, so the 500 body echoes the request id when
            // it could be read.
            reportError(toError(error));
            return internalServerErrorResponse(echoableRequestId(body));
        }
    }

    const fetchFace = async (request: Request, requestOptions?: McpHandlerRequestOptions): Promise<Response> => {
        if (closed) {
            throw new Error('This MCP handler has been closed');
        }
        try {
            return await handle(request, requestOptions);
        } catch (error) {
            reportError(toError(error));
            return internalServerErrorResponse(echoableRequestId(requestOptions?.parsedBody));
        }
    };

    return {
        fetch: fetchFace,
        notify,
        bus,
        close: async () => {
            closed = true;
            listenRouter.closeAll();
            const closing = [...inflight].map(server => server.close().catch(() => {}));
            inflight.clear();
            await Promise.all(closing);
        }
    };
}
