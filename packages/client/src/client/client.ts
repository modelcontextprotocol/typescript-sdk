import { DefaultJsonSchemaValidator } from '@modelcontextprotocol/client/_shims';
import type {
    BaseContext,
    CallToolRequest,
    CallToolResult,
    ClientCapabilities,
    ClientContext,
    ClientNotification,
    ClientOutgoingMethod,
    ClientRequest,
    CompleteRequest,
    CompleteResult,
    DiscoverResult,
    EmptyResult,
    GetPromptRequest,
    GetPromptResult,
    Implementation,
    InputRequiredOptions,
    JSONRPCNotification,
    JSONRPCRequest,
    JSONRPCResponse,
    JsonSchemaType,
    JsonSchemaValidator,
    jsonSchemaValidator,
    ListChangedHandlers,
    ListChangedOptions,
    ListPromptsRequest,
    ListPromptsResult,
    ListResourcesRequest,
    ListResourcesResult,
    ListResourceTemplatesRequest,
    ListResourceTemplatesResult,
    ListToolsRequest,
    ListToolsResult,
    LoggingLevel,
    MessageExtraInfo,
    MirroredRequestOptions,
    NonCompleteResultFlow,
    NotificationMethod,
    OutgoingRequestMiddleware,
    ProtocolEra,
    ProtocolOptions,
    ReadResourceRequest,
    ReadResourceResult,
    RequestMethod,
    RequestMiddleware,
    RequestOptions,
    ResolvedInputRequiredDriverConfig,
    Result,
    SdkLogger,
    ServerCapabilities,
    StandardSchemaV1,
    SubscribeRequest,
    SubscriptionFilter,
    Tool,
    Transport,
    UnsubscribeRequest,
    XMcpHeaderScanResult
} from '@modelcontextprotocol/core-internal';
import {
    assertExtensionCapabilitiesUnowned,
    assertWrappable,
    buildMcpParamHeaders,
    codecForVersion,
    DEFAULT_REQUEST_TIMEOUT_MSEC,
    DiscoverResultSchema,
    extensionStateOf,
    HEADER_MISMATCH_ERROR_CODE,
    instanceLogger,
    isClientOutgoingMethod,
    isInputRequiredResult,
    isJSONRPCErrorResponse,
    isJSONRPCRequest,
    isModernProtocolVersion,
    isSpecType,
    legacyProtocolVersions,
    ListChangedOptionsBaseSchema,
    mergeCapabilities,
    modernProtocolVersions,
    PARAM_HEADERS,
    parseSchema,
    Protocol,
    ProtocolError,
    ProtocolErrorCode,
    resolveInputRequiredDriverConfig,
    runInputRequiredFlow,
    scanXMcpHeaderDeclarations,
    SdkError,
    SdkErrorCode,
    SERVER_INFO_META_KEY,
    setInstanceLogger,
    setProtocolInstrumentation,
    SUBSCRIPTION_ID_META_KEY,
    SUPPORTED_MODERN_PROTOCOL_VERSIONS
} from '@modelcontextprotocol/core-internal';

import { currentEpoch, tokenTrackerOf } from './authEpoch';
import type { ClientExtension } from './extension';
import { installClientExtensions } from './extension';
import { defaultInstrumentation } from './openTelemetry';
import type { PriorDiscovery } from './probeClassifier';
import type { CacheMode, CacheScope, ResponseCacheStore } from './responseCache';
import { ClientResponseCache, InMemoryResponseCacheStore, MAX_CACHE_TTL_MS } from './responseCache';
import type { ResolvedVersionNegotiation, VersionNegotiationOptions } from './versionNegotiation';
import {
    callerCloseAbortError,
    detectProbeEnvironment,
    detectProbeTransportKind,
    disarmSpentCloseGuard,
    negotiateEra,
    negotiateStdioViaSibling,
    readStdioServerParams,
    resolveVersionNegotiation
} from './versionNegotiation';

/**
 * The server identity a `DiscoverResult` carries in
 * `_meta['io.modelcontextprotocol/serverInfo']` (a spec SHOULD — absent means
 * the server offered no identity). Runtime-validated with the spec-type
 * guard because `connect({ prior })` accepts caller-supplied values that
 * never saw a wire parse.
 */
function serverInfoFromDiscover(discover: DiscoverResult): Implementation | undefined {
    const fromMeta = discover._meta?.[SERVER_INFO_META_KEY];
    return isSpecType.Implementation(fromMeta) ? fromMeta : undefined;
}

/**
 * Elicitation default application helper. Applies defaults to the `data` based on the `schema`.
 *
 * @param schema - The schema to apply defaults to.
 * @param data - The data to apply defaults to.
 */
function applyElicitationDefaults(schema: JsonSchemaType | undefined, data: unknown): void {
    if (!schema || data === null || typeof data !== 'object') return;

    // Handle object properties
    if (schema.type === 'object' && schema.properties && typeof schema.properties === 'object') {
        const obj = data as Record<string, unknown>;
        const props = schema.properties as Record<string, JsonSchemaType & { default?: unknown }>;
        for (const key of Object.keys(props)) {
            const propSchema = props[key]!;
            // If missing or explicitly undefined, apply default if present
            if (obj[key] === undefined && Object.prototype.hasOwnProperty.call(propSchema, 'default')) {
                obj[key] = propSchema.default;
            }
            // Recurse into existing nested objects/arrays
            if (Object.hasOwn(obj, key)) {
                applyElicitationDefaults(propSchema, obj[key]);
            }
        }
    }

    if (Array.isArray(schema.anyOf)) {
        for (const sub of schema.anyOf) {
            // Skip boolean schemas (true/false are valid JSON Schemas but have no defaults)
            if (typeof sub !== 'boolean') {
                applyElicitationDefaults(sub, data);
            }
        }
    }

    // Combine schemas
    if (Array.isArray(schema.oneOf)) {
        for (const sub of schema.oneOf) {
            // Skip boolean schemas (true/false are valid JSON Schemas but have no defaults)
            if (typeof sub !== 'boolean') {
                applyElicitationDefaults(sub, data);
            }
        }
    }
}

/**
 * Determines which elicitation modes are supported based on declared client capabilities.
 *
 * According to the spec:
 * - An empty elicitation capability object defaults to form mode support (backwards compatibility)
 * - URL mode is only supported if explicitly declared
 *
 * @param capabilities - The client's elicitation capabilities
 * @returns An object indicating which modes are supported
 */
export function getSupportedElicitationModes(capabilities: ClientCapabilities['elicitation']): {
    supportsFormMode: boolean;
    supportsUrlMode: boolean;
} {
    if (!capabilities) {
        return { supportsFormMode: false, supportsUrlMode: false };
    }

    const hasFormCapability = capabilities.form !== undefined;
    const hasUrlCapability = capabilities.url !== undefined;

    // If neither form nor url are explicitly declared, form mode is supported (backwards compatibility)
    const supportsFormMode = hasFormCapability || (!hasFormCapability && !hasUrlCapability);
    const supportsUrlMode = hasUrlCapability;

    return { supportsFormMode, supportsUrlMode };
}

export type ClientOptions = ProtocolOptions & {
    /**
     * Extensions to set up at construction, in order. Each is advertised under
     * `capabilities.extensions[id]` as `{}`, then its `setup` runs with a
     * `ClientExtensionContext`. A duplicate id fails construction before any
     * extension is set up.
     *
     * Experimental: may change in a minor release while the extensions SEPs settle.
     *
     * @experimental
     */
    extensions?: readonly ClientExtension[];

    /**
     * Capabilities to advertise as being supported by this client.
     */
    capabilities?: ClientCapabilities;

    /**
     * Console-compatible sink for local SDK diagnostics. This does not affect MCP protocol
     * logging (`notifications/message`). Omitted methods discard diagnostics at that level.
     *
     * @default console
     */
    logger?: SdkLogger;

    /**
     * JSON Schema validator for tool output validation.
     *
     * The validator is used to validate structured content returned by tools
     * against their declared output schemas.
     *
     * @default Runtime-selected validator (AJV-backed on Node.js, `@cfworker/json-schema`-backed on browser/workerd runtimes)
     */
    jsonSchemaValidator?: jsonSchemaValidator;

    /**
     * Opt-in protocol version negotiation (protocol revision 2026-07-28 and later).
     *
     * **The default is `'legacy'`**: absent (or `mode: 'legacy'`), `connect()`
     * runs the plain 2025 sequence, byte-identical to today's behavior (no
     * probe, no new headers). Opt into `'auto'` or pin to talk to a 2026-07-28
     * server.
     *
     * - `mode: 'auto'` — `connect()` probes the server with `server/discover` first:
     *   definitive modern evidence selects the modern era; definitive legacy signals
     *   (and anything unrecognized) fall back to the plain legacy `initialize`
     *   handshake, byte-equivalent to a 2025 client. On the SDK's own stdio
     *   transport (the base `StdioClientTransport` exactly; subclasses probe in
     *   place) the probe runs on a short-lived sibling process spawned from the
     *   same parameters (one extra spawn per connect; its stderr is discarded) and
     *   the caller's transport starts once, after the era is known; HTTP — and
     *   custom or subclassed stdio-shaped transports — probe on the connection itself. A
     *   network outage rejects with a typed connect error. A probe timeout is
     *   transport-aware: on stdio it indicates a legacy server (some legacy servers
     *   never answer unknown pre-`initialize` requests) and falls back to
     *   `initialize`; on HTTP it rejects with a typed timeout
     *   error (silence on a deployed server is an outage, not a legacy signal).
     * - `mode: { pin: '2026-07-28' }` — modern era at exactly the pinned revision;
     *   no probe-and-fallback: anything else fails loudly.
     *
     * Probe policy lives under `probe: { timeoutMs?, maxRetries? }`; the probe
     * inherits the client's standard request timeout unless overridden, and
     * `maxRetries` (default `0`) governs timeout re-sends only — the
     * spec-mandated `-32022` corrective continuation is never counted against it.
     *
     * Once a modern era is negotiated, the client automatically attaches the
     * per-request `_meta` envelope (the reserved protocol-version / client-info /
     * client-capabilities keys) to every outgoing request and notification;
     * user-supplied `_meta` keys take precedence over the auto-attached ones.
     */
    versionNegotiation?: VersionNegotiationOptions;

    /**
     * Multi-round-trip auto-fulfilment (protocol revision 2026-07-28).
     *
     * On the 2026-07-28 era, servers obtain client input (elicitation,
     * sampling, roots) by answering `tools/call`, `prompts/get`, or
     * `resources/read` with an `input_required` result instead of sending a
     * server→client request. By default the client fulfils those embedded
     * requests automatically through the SAME handlers registered via
     * {@linkcode Client.setRequestHandler | setRequestHandler} (e.g.
     * `elicitation/create`), then retries the original call with the
     * collected `inputResponses` and a byte-exact echo of the opaque
     * `requestState`, on a fresh request id, up to `maxRounds` rounds.
     * `client.callTool()` (and its siblings) keep returning their plain
     * result type — the interactive rounds happen inside the call.
     *
     * Set `autoFulfill: false` for manual mode: an `input_required` response
     * then surfaces as a typed error unless the individual call passes
     * `allowInputRequired: true` (pair it with `withInputRequired()` on the
     * explicit-schema path to type both outcomes).
     *
     * Has no effect on 2025-era connections, which have no `input_required`
     * vocabulary.
     */
    inputRequired?: InputRequiredOptions;

    /**
     * Configure handlers for list changed notifications (tools, prompts, resources).
     *
     * @example
     * ```ts source="./client.examples.ts#ClientOptions_listChanged"
     * const client = new Client(
     *     { name: 'my-client', version: '1.0.0' },
     *     {
     *         listChanged: {
     *             tools: {
     *                 onChanged: (error, tools) => {
     *                     if (error) {
     *                         console.error('Failed to refresh tools:', error);
     *                         return;
     *                     }
     *                     console.log('Tools updated:', tools);
     *                 }
     *             },
     *             prompts: {
     *                 onChanged: (error, prompts) => console.log('Prompts updated:', prompts)
     *             }
     *         }
     *     }
     * );
     * ```
     */
    listChanged?: ListChangedHandlers;

    /**
     * Cap on the number of pages the auto-aggregating
     * {@linkcode Client.listTools | listTools()} /
     * {@linkcode Client.listPrompts | listPrompts()} /
     * {@linkcode Client.listResources | listResources()} /
     * {@linkcode Client.listResourceTemplates | listResourceTemplates()} walk
     * fetches before throwing (a defence against a server whose `nextCursor`
     * never converges). `0` disables the cap. Default: `64`. Applies only to
     * the no-argument auto-aggregate path; an explicit-`cursor` per-page call
     * is never capped.
     */
    listMaxPages?: number;

    /**
     * The response-cache store backing the client's derived views (the cached
     * `tools/list` result that {@linkcode Client.callTool | callTool}'s output
     * validation and SEP-2243 header mirroring read) and the SEP-2549
     * cache-hint serving on the cacheable verbs. Defaults to a fresh
     * {@linkcode InMemoryResponseCacheStore} per client.
     *
     * Entries are automatically scoped by connected-server identity (derived
     * from `serverInfo` after connect) AND, for `'private'`-scoped results,
     * by `cachePartition` — encoded collision-free via `JSON.stringify`, so a
     * server cannot craft a `serverInfo` that bleeds into another server's
     * namespace or another principal's slot. One store may therefore back
     * several clients (e.g. a host pool against the same server, or one
     * persistent KV across servers); `list_changed` evictions are scoped to
     * the connected server's partitions, so co-tenants are unaffected. Set
     * `cachePartition` to your principal identifier (e.g. the auth subject)
     * when sharing across principals. Note `serverInfo` is self-reported — a
     * server that deliberately impersonates
     * another's `name`/`version` shares its `'public'` slot; the
     * per-principal isolation via `cachePartition` holds regardless.
     *
     * A method that has had `use` middleware is cached in the client's own
     * memory instead of this store.
     */
    responseCacheStore?: ResponseCacheStore;

    /**
     * Opaque per-principal identifier for response-cache writes whose
     * server-reported `cacheScope` is `'private'` (the spec's "MUST NOT share
     * across authorization contexts"). Within the connected server's
     * namespace, `'public'`-scoped entries live at the shared
     * `[serverIdentity, '']` partition and `'private'`-scoped entries at
     * `[serverIdentity, cachePartition]`. Set this to a stable identity of
     * the authorization context (e.g. the auth subject) when one
     * `responseCacheStore` backs several principals; with the
     * default `''` every entry — public or private — lives at the server's
     * shared partition, which is the safe single-tenant posture.
     */
    cachePartition?: string;

    /**
     * TTL (ms) applied when a cacheable result arrives without a `ttlMs`
     * field. Default `0` — a result without an explicit hint is never served
     * from cache (every call refetches), but it is still **stored** so the
     * `tools/list`-derived index that {@linkcode Client.callTool | callTool}'s
     * SEP-2243 mirroring and output-schema validation read keeps working
     * regardless. The spec defines absent-or-≤0 as "immediately stale".
     */
    defaultCacheTtlMs?: number;

    /**
     * Default close posture for {@linkcode Client.close | close()}.
     *
     * `true` (or an object with a `timeoutMs`) makes every parameterless
     * `close()` call wait for in-flight requests to settle before the
     * transport closes — useful for SIGINT-style shutdowns where the caller
     * does not know what is in flight. `false` or absent keeps today's
     * behavior: the transport closes immediately and in-flight requests
     * settle with a connection-closed error.
     *
     * An explicit argument to `close()` always wins over this default.
     */
    gracefulClose?: boolean | { timeoutMs?: number };
};

/**
 * Options for {@linkcode Client.close | Client.close()}.
 */
export type ClientCloseOptions = {
    /**
     * Wait for in-flight requests to settle before closing the transport.
     * `true` uses the default drain timeout (2s); an object sets
     * `timeoutMs` explicitly. `false` closes immediately (the default
     * behavior when absent, unless {@linkcode ClientOptions.gracefulClose}
     * was set at construction).
     *
     * Without draining, the transport's teardown aborts in-flight HTTP
     * requests that the server may have already answered, which
     * instrumentation such as OpenTelemetry's undici instrumentation reports
     * as aborted requests (`UND_ERR_ABORTED` on 200 OK responses). Draining
     * lets those responses land first so telemetry reflects the real outcome.
     */
    drainPendingRequests?: boolean | { timeoutMs?: number };
};

/**
 * Options for {@linkcode Client.connect}. Extends {@linkcode RequestOptions}
 * (the timeout/signal apply to the connect-time handshake or probe) with the
 * cached-era-verdict knob.
 */
export type ConnectOptions = RequestOptions & {
    /**
     * A cached era verdict, taking precedence over `versionNegotiation`:
     * `{ kind: 'modern', discover }` adopts a prior {@linkcode DiscoverResult}
     * with zero round trips (throws `SdkError(EraNegotiationFailed)` on no
     * 2026-07-28+ overlap); `{ kind: 'legacy' }` skips the probe and runs the
     * plain legacy `initialize` handshake. Freshness is the supplying host's
     * responsibility — see {@linkcode PriorDiscovery}. Reuse only within one
     * authorization context.
     */
    prior?: PriorDiscovery;
};

/**
 * Rejects malformed persisted blobs with a typed `SdkError` before any state
 * change: unrecognized `kind`, a legacy verdict also carrying
 * DiscoverResult-shaped members (a corrupt blob must never era-choose), or a
 * modern `discover` payload failing the wire path's schema.
 */
function validatePrior(prior: PriorDiscovery): PriorDiscovery {
    if (typeof prior === 'object' && prior !== null) {
        if (prior.kind === 'legacy' && !('supportedVersions' in prior) && !('discover' in prior)) {
            return prior;
        }
        // Validation only: the blob is adopted verbatim, so unknown nested
        // members survive re-persistence via getDiscoverResult().
        if (prior.kind === 'modern' && DiscoverResultSchema.safeParse(prior.discover).success) {
            return prior;
        }
    }
    throw new SdkError(
        SdkErrorCode.EraNegotiationFailed,
        "connect({ prior }): unrecognized prior — expected { kind: 'modern', discover } or { kind: 'legacy' }"
    );
}

/**
 * {@linkcode RequestOptions} extended with the per-call cache disposition for
 * the cacheable verbs (`listTools()` / `listPrompts()` / `listResources()` /
 * `listResourceTemplates()` / `readResource()`). See {@linkcode CacheMode}.
 */
export type CacheableRequestOptions = RequestOptions & {
    /**
     * `'use'` (default) serves a still-fresh cached entry without a round
     * trip; `'refresh'` always fetches and re-stores; `'bypass'` fetches
     * without consulting or writing the cache. Applies to the no-`cursor`
     * auto-aggregate path on the list verbs and to `readResource`; ignored
     * elsewhere.
     */
    cacheMode?: CacheMode;
};

/**
 * Options for {@linkcode Client.callTool}. Extends {@linkcode RequestOptions}
 * with an escape hatch for callers that already hold the tool definition
 * (e.g. from a previous session or configuration) — pass it via
 * `toolDefinition` so SEP-2243 `Mcp-Param-*` header mirroring can run without a
 * prior `tools/list`.
 */
export type CallToolRequestOptions = RequestOptions & {
    /**
     * The tool definition to use for SEP-2243 `Mcp-Param-*` header mirroring on
     * a 2026-07-28 connection over Streamable HTTP, AND for output-schema
     * validation of the result. When set, the client uses this definition's
     * `inputSchema` and `outputSchema` instead of (and without consulting) the
     * cached `tools/list` result, so the two derived views agree.
     */
    toolDefinition?: Tool;
};

/**
 * `list_changed` notification → response-cache method(s) to evict. `resources`
 * covers both list verbs (the spec's "relevant notification ⇒ immediately
 * stale").
 */
const LIST_CHANGED_EVICTIONS: Readonly<Record<string, readonly string[]>> = {
    'notifications/tools/list_changed': ['tools/list'],
    'notifications/prompts/list_changed': ['prompts/list'],
    'notifications/resources/list_changed': ['resources/list', 'resources/templates/list']
};

const DEFAULT_LIST_MAX_PAGES = 64;

// How an `openStream` request ended: `local` on close(), `graceful` on a result, else `remote` (`error` on an error response or failed send).
export type StreamEnd = { cause: 'local' } | { cause: 'graceful'; result: Record<string, unknown> } | { cause: 'remote'; error?: Error };

// A long-lived request opened by `clientInternals.openStream`; `id` is its JSON-RPC id and the subscription id its frames carry.
export interface StreamHandle {
    readonly id: string;
    close(): Promise<void>;
}

// Package-internal (not exported from the package): what the `ext/` clients share with Client. Not a static block, which would keep Client in every bundle.
export const clientInternals: {
    openStream(
        client: Client,
        request: { method: string; params: Record<string, unknown> },
        handlers: { onNotification(notification: JSONRPCNotification): void; onEnd(end: StreamEnd): void },
        options?: { headers?: Readonly<Record<string, string>> }
    ): StreamHandle;
    // Runs `listener` whenever the client's connection closes or a fresh connect replaces it, until the returned function removes it.
    onClose(client: Client, listener: () => void): () => void;
    enforceStrictCapabilities(client: Client): boolean;
    logger(client: Client): SdkLogger;
    walkPages<R extends { nextCursor?: string }>(
        client: Client,
        method: string,
        fetchPage: (cursor: string | undefined) => Promise<R>,
        items: (page: R) => unknown[]
    ): Promise<R>;
    readResource(
        client: Client,
        params: ReadResourceRequest['params'],
        options?: CacheableRequestOptions
    ): Promise<{ result: ReadResourceResult; cached: boolean }>;
    /** `Client.callTool`'s steps around the caller's own `tools/call` send, which may receive another result kind. */
    callToolSteps<R>(
        client: Client,
        params: CallToolRequest['params'],
        options: CallToolRequestOptions | undefined,
        send: (options: CallToolRequestOptions | undefined) => Promise<R>
    ): Promise<{ result: R; validateOutput: (result: CallToolResult) => void }>;
} = {
    openStream: (client, request, handlers, options) => client['_openStream'](request, handlers, options),
    onClose: (client, listener) => {
        client['_closeListeners'].add(listener);
        return () => void client['_closeListeners'].delete(listener);
    },
    enforceStrictCapabilities: client => client['_enforceStrictCapabilities'],
    logger: client => instanceLogger(client),
    walkPages: (client, method, fetchPage, items) => client['_walkPages'](method, fetchPage, items),
    readResource: (client, params, options) => client['_readResource'](params, options),
    callToolSteps: (client, params, options, send) => client['_callToolSteps'](params, options, send)
};

/**
 * A handle to an open `subscriptions/listen` stream (protocol revision
 * 2026-07-28). Change notifications delivered on the stream dispatch to the
 * existing {@linkcode Client.setNotificationHandler} registrations.
 */
export interface McpSubscription {
    /**
     * The subset of the requested filter the server agreed to honor (from
     * `notifications/subscriptions/acknowledged`).
     */
    readonly honoredFilter: SubscriptionFilter;
    /**
     * Tears the subscription down. Idempotent. Aborts the listen request's
     * stream (where the transport supports it) AND sends
     * `notifications/cancelled` referencing the listen request id — both,
     * always, so close works on any transport.
     */
    close(): Promise<void>;
    /**
     * Resolves exactly once when the subscription has terminated. Never
     * rejects — this is an observation, not an operation.
     *
     * - `'local'` — you called {@linkcode close} (or aborted the
     *   `RequestOptions.signal` you passed to `listen()`).
     * - `'graceful'` — the server ended the subscription deliberately by
     *   sending the empty `subscriptions/listen` response (e.g. on shutdown).
     * - `'remote'` — the stream ended without a response, or the transport
     *   dropped — an unexpected disconnect. Re-listen if you still want
     *   events.
     */
    readonly closed: Promise<'local' | 'graceful' | 'remote'>;
}

/** @internal */
interface ListenStateEntry {
    /**
     * The single funnel for the per-listen `opening → open → closed` state
     * machine. Every transport-level feed source — the `_onnotification` /
     * `_onresponse` / `_onclose` overrides, `onRequestStreamEnd`, send
     * failure, ack timeout, caller-signal abort, `_resetConnectionState` —
     * routes through it.
     */
    settle: (outcome: { ack: SubscriptionFilter } | { cause: 'local' | 'graceful' | 'remote'; error?: Error }) => void;
}

/**
 * Per-tool result of compiling an `outputSchema` (SEP-2106). Stored on the
 * response-cache substrate's stamp-keyed `name → validator` index so it
 * inherits that substrate's invalidation lifecycle (`list_changed` evicts,
 * a refetched `tools/list` re-derives, `resetForReconnect` clears) — no
 * parallel map to keep in sync.
 *
 * @internal
 */
type OutputSchemaCompileResult =
    | { ok: true; validator: JsonSchemaValidator<unknown> }
    | { ok: false; validator?: undefined; compileError: unknown };

/**
 * An MCP client on top of a pluggable transport.
 *
 * The client will automatically begin the initialization flow with the server when {@linkcode connect} is called.
 *
 * To handle server-initiated requests (sampling, elicitation, roots), call {@linkcode setRequestHandler}.
 * The client must declare the corresponding capability for the handler to be accepted. For
 * `sampling/createMessage` and `elicitation/create`, the handler is automatically wrapped with
 * schema validation for both the incoming request and the returned result.
 *
 * Note: the `roots/list` and `sampling/createMessage` handler surfaces (and the corresponding
 * `roots` and `sampling` capabilities) are deprecated as of protocol version 2026-07-28
 * (SEP-2577). They remain functional during the deprecation window (at least twelve months).
 * Migrate sampling to calling LLM provider APIs directly, and roots to passing paths via tool
 * parameters, resource URIs, or configuration.
 *
 * @example Handling a sampling request
 * ```ts source="./client.examples.ts#Client_setRequestHandler_sampling"
 * client.setRequestHandler('sampling/createMessage', async request => {
 *     const lastMessage = request.params.messages.at(-1);
 *     console.log('Sampling request:', lastMessage);
 *
 *     // In production, send messages to your LLM here
 *     return {
 *         model: 'my-model',
 *         role: 'assistant' as const,
 *         content: {
 *             type: 'text' as const,
 *             text: 'Response from the model'
 *         }
 *     };
 * });
 * ```
 */
export class Client extends Protocol<ClientContext> {
    private _serverCapabilities?: ServerCapabilities;
    private _serverVersion?: Implementation;
    private _capabilities: ClientCapabilities;
    private _instructions?: string;
    private _jsonSchemaValidator: jsonSchemaValidator;
    /**
     * The response-cache substrate. Owns the backing store, the per-method
     * eviction-generation counter, the user-supplied/default flag, and the
     * stamp-memoized derived `name → Tool` / `name → output-validator`
     * indices — the cache-coordination state that used to live as separate
     * private fields here. The internal aggregating walk writes one entry per
     * list verb; `list_changed` evicts the matching method;
     * `_resetConnectionState` resets the lot. {@linkcode callTool}'s
     * output-schema validation reads the derived `outputValidator` index (the
     * substrate's first production caller); the stacked SEP-2243 PR wires
     * `Mcp-Param-*` mirroring through `toolDefinition` on top.
     */
    private readonly _cache: ClientResponseCache;
    private readonly _defaultCacheTtlMs: number;
    private readonly _listMaxPages: number;
    private _listChangedDebounceTimers: Map<string, ReturnType<typeof setTimeout>> = new Map();
    /**
     * The constructor `listChanged` configuration. Durable across reconnects:
     * read fresh on every connect (legacy or modern), never consumed.
     */
    private readonly _listChangedConfig?: ListChangedHandlers;
    private _enforceStrictCapabilities: boolean;
    /** The constructor `gracefulClose` posture applied when `close()` gets no explicit argument. */
    private readonly _gracefulCloseDefault?: boolean | { timeoutMs?: number };
    private _versionNegotiation?: VersionNegotiationOptions;
    private _supportedProtocolVersionsOption?: string[];
    private _inputRequiredDriverConfig: ResolvedInputRequiredDriverConfig;
    /**
     * Active subscriptions/listen state, keyed by subscription id (= the
     * listen request's JSON-RPC id verbatim). The id is a STRING from a
     * Client-owned counter (`'listen:' + N`) — JSON-RPC permits string ids,
     * and Protocol's numeric `_requestMessageId` counter only ever issues
     * numbers, so listen ids cannot collide with ordinary request ids.
     */
    private _listenState = new Map<string, ListenStateEntry>();
    private _nextListenId = 0;
    // Live `openStream` requests keyed by their `stream:N` id; an entry is removed when its stream ends.
    private _streamState = new Map<string, { onNotification(notification: JSONRPCNotification): void; end(end: StreamEnd): void }>();
    private _nextStreamId = 0;
    // Run by `_onclose` and `_resetConnectionState` after the request streams end; added through `clientInternals.onClose`.
    private _closeListeners = new Set<() => void>();
    /** The auto-opened subscription backing ClientOptions.listChanged on a modern connection. */
    private _autoOpenedSubscription?: McpSubscription;
    /** Backing store for {@linkcode getDiscoverResult}. Per-connection. */
    private _discoverResult?: DiscoverResult;

    /**
     * Clears every per-connection field in one place. Called at the start of
     * each fresh (non-resuming) connect and from `close()`, so a stale
     * negotiated era / server identity / auto-opened subscription cannot
     * survive a reconnect.
     */
    private _resetConnectionState(): void {
        this._negotiatedProtocolVersion = undefined;
        this._serverCapabilities = undefined;
        this._serverVersion = undefined;
        this._instructions = undefined;
        this._discoverResult = undefined;
        this._autoOpenedSubscription = undefined;
        // Settle every live per-listen state machine before clearing the map:
        // a fresh connect (or close) on a connection whose prior transport
        // never fired onclose would otherwise leave an in-flight listen()
        // promise hanging forever. Each entry's settle() deletes only itself
        // (Map self-delete during iteration is well-defined).
        if (this._listenState.size > 0) {
            const reason = new SdkError(
                SdkErrorCode.ConnectionClosed,
                'subscriptions/listen: client reconnected or closed; subscription state from the previous connection was reset'
            );
            for (const entry of this._listenState.values()) {
                entry.settle({ cause: 'remote', error: reason });
            }
        }
        this._listenState.clear();
        this._endStreams();
        this._runCloseListeners();
        // Debounce timers are connection-scoped: a callback armed on a
        // connection that is now gone must not fire onto whatever connection
        // (if any) replaces it.
        for (const timer of this._listChangedDebounceTimers.values()) {
            clearTimeout(timer);
        }
        this._listChangedDebounceTimers.clear();
        // A user-supplied store is NOT cleared on reconnect/close — that would
        // defeat the only reason to supply one. The per-instance default IS
        // cleared (it is connection-scoped); derived indices and unwrapped
        // methods' generations are dropped regardless. The default impl is
        // synchronous, so the call returns plain void here.
        this._cache.resetForReconnect();
    }

    override async close(options?: ClientCloseOptions): Promise<void> {
        // An explicit argument wins over the constructor default. `false`
        // (or absent with no default) drains nothing — the historical
        // immediate-close behavior.
        const resolved = options?.drainPendingRequests ?? this._gracefulCloseDefault;
        try {
            await super.close(resolved ? { drainPendingRequests: resolved } : undefined);
        } finally {
            // Per-connection state is cleared even when the transport's close
            // rejects, so a stale negotiated era / live listen state cannot
            // survive a failed close.
            this._resetConnectionState();
        }
    }

    /**
     * Initializes this client with the given name and version information.
     */
    constructor(
        private _clientInfo: Implementation,
        options?: ClientOptions
    ) {
        super(options);
        setInstanceLogger(this, options?.logger);
        if (options?.openTelemetry === true) setProtocolInstrumentation(this, defaultInstrumentation());
        this._capabilities = options?.capabilities ? { ...options.capabilities } : {};
        this._jsonSchemaValidator = options?.jsonSchemaValidator ?? new DefaultJsonSchemaValidator();
        this._enforceStrictCapabilities = options?.enforceStrictCapabilities ?? false;
        this._gracefulCloseDefault = options?.gracefulClose;
        this._versionNegotiation = options?.versionNegotiation;
        this._supportedProtocolVersionsOption = options?.supportedProtocolVersions;
        // Multi-round-trip auto-fulfilment driver (2026-07-28): on by default,
        // configurable via ClientOptions.inputRequired.
        this._inputRequiredDriverConfig = resolveInputRequiredDriverConfig(options?.inputRequired);
        // Response-cache substrate. A fresh in-memory store is allocated when
        // the caller does not supply one — never share a default across
        // instances (see ClientOptions.responseCacheStore).
        this._cache = new ClientResponseCache(
            options?.responseCacheStore ?? new InMemoryResponseCacheStore(),
            options?.responseCacheStore !== undefined,
            error => this._reportStoreError(error),
            options?.cachePartition ?? ''
        );
        this._defaultCacheTtlMs = options?.defaultCacheTtlMs ?? 0;
        this._listMaxPages = options?.listMaxPages ?? DEFAULT_LIST_MAX_PAGES;

        // Store list changed config for setup after connection (when we know server capabilities)
        if (options?.listChanged) {
            this._listChangedConfig = options.listChanged;
        }

        installClientExtensions(this, options?.extensions ?? [], options?.capabilities);
    }

    protected override buildContext(ctx: BaseContext, _transportInfo?: MessageExtraInfo): ClientContext {
        return ctx;
    }

    /**
     * Era-keyed direction enforcement for inbound traffic on channels whose
     * transport does not classify (e.g. stdio): the 2026-07-28 era has no
     * server→client JSON-RPC request channel — server-to-client interactions
     * are carried in-band in `input_required` results — and on stdio the
     * client must never write JSON-RPC responses. An inbound request arriving
     * on a connection that negotiated a modern era is therefore dropped
     * (surfaced via `onerror`) rather than answered. Connections on a legacy
     * era — and all responses and notifications — keep today's dispatch path.
     */
    protected override _shouldDropInbound(message: JSONRPCRequest | JSONRPCNotification): 'drop' | undefined {
        if (
            this._negotiatedProtocolVersion !== undefined &&
            isModernProtocolVersion(this._negotiatedProtocolVersion) &&
            isJSONRPCRequest(message)
        ) {
            return 'drop';
        }
        return undefined;
    }

    /**
     * Per-request `_meta` envelope auto-emission (protocol revision 2026-07-28):
     * on a connection that negotiated a modern era — auto-negotiated or pinned —
     * every outgoing request and notification automatically carries the reserved
     * protocol-version / client-info / client-capabilities `_meta` keys (the
     * same envelope the connect-time `server/discover` probe sends).
     * User-supplied `_meta` keys take precedence over the auto-attached ones.
     *
     * Legacy-era connections return `undefined`: the envelope seam is a no-op
     * and outbound traffic is byte-identical to a 2025 client (the legacy
     * `'auto'` fallback included).
     */
    protected override _outboundMetaEnvelope(): Readonly<Record<string, unknown>> | undefined {
        const version = this._negotiatedProtocolVersion;
        if (version === undefined) return undefined;
        // The era branch lives in the codec: the 2025 era's `outboundEnvelope`
        // is `undefined` (legacy bytes stay identical); the 2026 era builds
        // the keyed object.
        return this._wireCodec().outboundEnvelope({
            protocolVersion: version,
            clientInfo: this._clientInfo,
            clientCapabilities: this._capabilities
        });
    }

    /**
     * Wires the multi-round-trip auto-fulfilment engine (protocol revision
     * 2026-07-28) into the response funnel: an `input_required` answer is
     * fulfilled through the registered elicitation/sampling/roots handlers
     * and the original request retried via `flow.retry`, up to
     * `inputRequired.maxRounds` rounds. With auto-fulfilment disabled the
     * response surfaces as a typed error steering to manual mode.
     */
    protected override _resolveNonCompleteResult<T extends StandardSchemaV1>(
        decoded: { kind: 'input_required'; inputRequests: Record<string, unknown>; requestState?: string },
        flow: NonCompleteResultFlow<T>
    ): Promise<unknown> {
        if (!this._inputRequiredDriverConfig.autoFulfill) {
            return Promise.reject(
                new SdkError(
                    SdkErrorCode.UnsupportedResultType,
                    `Unsupported result type 'input_required' for ${flow.request.method}: ` +
                        `multi-round-trip auto-fulfilment is not enabled on this instance — ` +
                        `pass allowInputRequired: true to handle it manually, or enable inputRequired.autoFulfill`,
                    { resultType: 'input_required', method: flow.request.method }
                )
            );
        }
        return runInputRequiredFlow(
            {
                getRequestHandler: method =>
                    this._getRequestHandler(method) as ((request: JSONRPCRequest, ctx: unknown) => Promise<Result>) | undefined,
                buildContext: baseCtx => this.buildContext(baseCtx, undefined),
                sessionId: this.transport?.sessionId
            },
            this._inputRequiredDriverConfig,
            decoded,
            flow
        );
    }

    /**
     * Set up handlers for list changed notifications based on config and server capabilities.
     * This should only be called after initialization when server capabilities are known.
     * Handlers are silently skipped if the server doesn't advertise the corresponding listChanged capability.
     * @internal
     */
    private _setupListChangedHandlers(config: ListChangedHandlers): void {
        // Every autoRefresh fetcher forces `cacheMode: 'refresh'`: the
        // notification handler's `_cache.evict()` runs first, but a custom
        // store whose `delete()` no-ops (or rejects) leaves the stale entry
        // in place — a default-mode `list*()` would then cache-serve the very
        // entry the notification declared stale. `'refresh'` bypasses the
        // cache read so the fetcher always reaches the wire and overwrites.
        if (config.tools && this._serverCapabilities?.tools?.listChanged) {
            this._setupListChangedHandler('tools', 'notifications/tools/list_changed', config.tools, async () => {
                const result = await this.listTools(undefined, { cacheMode: 'refresh' });
                return result.tools;
            });
        }

        if (config.prompts && this._serverCapabilities?.prompts?.listChanged) {
            this._setupListChangedHandler('prompts', 'notifications/prompts/list_changed', config.prompts, async () => {
                const result = await this.listPrompts(undefined, { cacheMode: 'refresh' });
                return result.prompts;
            });
        }

        if (config.resources && this._serverCapabilities?.resources?.listChanged) {
            this._setupListChangedHandler('resources', 'notifications/resources/list_changed', config.resources, async () => {
                const result = await this.listResources(undefined, { cacheMode: 'refresh' });
                return result.resources;
            });
        }
    }

    /**
     * Registers new capabilities. This can only be called before connecting to a transport.
     *
     * The new capabilities will be merged with any existing capabilities previously given (e.g., at initialization).
     */
    public registerCapabilities(capabilities: ClientCapabilities): void {
        if (this.transport) {
            throw new Error('Cannot register capabilities after connecting to transport');
        }
        assertExtensionCapabilitiesUnowned(this, capabilities);

        this._capabilities = mergeCapabilities(this._capabilities, capabilities);
    }

    /**
     * Configure protocol version negotiation before connecting (equivalent to
     * passing `versionNegotiation` at construction time). Can only be called
     * before connecting to a transport. Passing `undefined` clears a previously
     * configured negotiation, restoring the default `'legacy'` posture.
     *
     * See {@linkcode ClientOptions | ClientOptions.versionNegotiation} for the mode semantics.
     */
    public setVersionNegotiation(options: VersionNegotiationOptions | undefined): void {
        if (this.transport) {
            throw new Error('Cannot configure version negotiation after connecting to transport');
        }
        this._versionNegotiation = options;
    }

    /**
     * Enforces client-side validation for `elicitation/create` and `sampling/createMessage`
     * regardless of how the handler was registered.
     */
    protected override _wrapHandler(
        method: string,
        handler: (request: JSONRPCRequest, ctx: ClientContext) => Promise<Result>
    ): (request: JSONRPCRequest, ctx: ClientContext) => Promise<Result> {
        if (method === 'elicitation/create') {
            return async (request, ctx) => {
                // Era-exact validation via the function-only WireCodec
                // contract: resolved from the instance era at dispatch time.
                // On the 2025 era the method is a wire request (registry
                // validator); on the 2026 era it is in-band vocabulary
                // reached only via the multi-round-trip driver, so the wire
                // validator returns `not-in-era` and we fall through to the
                // in-band one. The era registry entry IS the plain
                // ElicitResult schema (the result map is aligned to the
                // typed map — no widened unions), so no narrower surface is
                // needed.
                const codec = codecForVersion(this._negotiatedProtocolVersion);
                let validatedRequest = codec.validateRequest('elicitation/create', request);
                if (!validatedRequest.ok && validatedRequest.reason === 'not-in-era') {
                    validatedRequest = codec.validateInputRequest('elicitation/create', request);
                }
                if (!validatedRequest.ok) {
                    throw new ProtocolError(
                        validatedRequest.reason === 'not-in-era' ? ProtocolErrorCode.InternalError : ProtocolErrorCode.InvalidParams,
                        validatedRequest.reason === 'not-in-era'
                            ? 'No wire schema for elicitation/create in the resolved era'
                            : `Invalid elicitation request: ${validatedRequest.message}`
                    );
                }

                const { params } = validatedRequest.value;
                params.mode = params.mode ?? 'form';
                const { supportsFormMode, supportsUrlMode } = getSupportedElicitationModes(this._capabilities.elicitation);

                if (params.mode === 'form' && !supportsFormMode) {
                    throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Client does not support form-mode elicitation requests');
                }

                if (params.mode === 'url' && !supportsUrlMode) {
                    throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Client does not support URL-mode elicitation requests');
                }

                const result = await handler(request, ctx);

                let validationResult = codec.validateResult('elicitation/create', result);
                if (!validationResult.ok && validationResult.reason === 'not-in-era') {
                    validationResult = codec.validateInputResponse('elicitation/create', result);
                }
                if (!validationResult.ok) {
                    throw new ProtocolError(
                        validationResult.reason === 'not-in-era' ? ProtocolErrorCode.InternalError : ProtocolErrorCode.InvalidParams,
                        validationResult.reason === 'not-in-era'
                            ? 'No wire schema for elicitation/create in the resolved era'
                            : `Invalid elicitation result: ${validationResult.message}`
                    );
                }

                const validatedResult = validationResult.value;
                const requestedSchema = params.mode === 'form' ? (params.requestedSchema as JsonSchemaType) : undefined;

                if (
                    params.mode === 'form' &&
                    validatedResult.action === 'accept' &&
                    validatedResult.content &&
                    requestedSchema &&
                    this._capabilities.elicitation?.form?.applyDefaults
                ) {
                    try {
                        applyElicitationDefaults(requestedSchema, validatedResult.content);
                    } catch {
                        // gracefully ignore errors in default application
                    }
                }

                return validatedResult;
            };
        }

        if (method === 'sampling/createMessage') {
            return async (request, ctx) => {
                // Era-exact validation via the instance era (see above): wire
                // request validator on the 2025 era; on the 2026 era sampling
                // is in-band vocabulary (it reaches the handler only as an
                // embedded input request) so the wire validator returns
                // `not-in-era` and we fall through to the in-band one.
                const codec = codecForVersion(this._negotiatedProtocolVersion);
                let validatedRequest = codec.validateRequest('sampling/createMessage', request);
                if (!validatedRequest.ok && validatedRequest.reason === 'not-in-era') {
                    validatedRequest = codec.validateInputRequest('sampling/createMessage', request);
                }
                if (!validatedRequest.ok) {
                    throw new ProtocolError(
                        validatedRequest.reason === 'not-in-era' ? ProtocolErrorCode.InternalError : ProtocolErrorCode.InvalidParams,
                        validatedRequest.reason === 'not-in-era'
                            ? 'No wire schema for sampling/createMessage in the resolved era'
                            : `Invalid sampling request: ${validatedRequest.message}`
                    );
                }

                const { params } = validatedRequest.value;

                const result = await handler(request, ctx);

                // The result-side validator mirrors the request-side selection
                // so both stay on the same era's vocabulary. On the 2025 era
                // the schema depends on the REQUEST params (tools vs no tools)
                // — `samplingResultVariant` owns that pair. On the 2026 era
                // it returns `not-in-era` and we fall through to the embedded
                // response validator (it covers plain and tool-bearing
                // responses alike).
                const hasTools = Boolean(params.tools || params.toolChoice);
                let validatedResult = codec.samplingResultVariant(hasTools, result);
                if (!validatedResult.ok && validatedResult.reason === 'not-in-era') {
                    validatedResult = codec.validateInputResponse('sampling/createMessage', result);
                }
                if (!validatedResult.ok) {
                    throw new ProtocolError(
                        validatedResult.reason === 'not-in-era' ? ProtocolErrorCode.InternalError : ProtocolErrorCode.InvalidParams,
                        validatedResult.reason === 'not-in-era'
                            ? 'No result schema for sampling/createMessage in the resolved era'
                            : `Invalid sampling result: ${validatedResult.message}`
                    );
                }

                return validatedResult.value;
            };
        }

        return handler;
    }

    protected assertCapability(capability: keyof ServerCapabilities, method: string): void {
        if (!this._serverCapabilities?.[capability]) {
            throw new SdkError(SdkErrorCode.CapabilityNotSupported, `Server does not support ${capability} (required for ${method})`);
        }
    }

    /**
     * Connects to a server via the given transport and performs the MCP initialization handshake.
     *
     * @example Basic usage (stdio)
     * ```ts source="./client.examples.ts#Client_connect_stdio"
     * const client = new Client({ name: 'my-client', version: '1.0.0' });
     * const transport = new StdioClientTransport({ command: 'my-mcp-server' });
     * await client.connect(transport);
     * ```
     *
     * @example Streamable HTTP with SSE fallback
     * ```ts source="./client.examples.ts#Client_connect_sseFallback"
     * const baseUrl = new URL(url);
     *
     * try {
     *     // Try modern Streamable HTTP transport first
     *     const client = new Client({ name: 'my-client', version: '1.0.0' });
     *     const transport = new StreamableHTTPClientTransport(baseUrl);
     *     await client.connect(transport);
     *     return { client, transport };
     * } catch {
     *     // Fall back to legacy SSE transport
     *     const client = new Client({ name: 'my-client', version: '1.0.0' });
     *     const transport = new SSEClientTransport(baseUrl);
     *     await client.connect(transport);
     *     return { client, transport };
     * }
     * ```
     */
    override async connect(transport: Transport, options?: ConnectOptions): Promise<void> {
        // `!= null`: a persisted prior slot naturally revives as JSON `null`
        // — treat it like an absent option, not a shape error.
        if (options?.prior != null) {
            // Cached era verdict: bypasses versionNegotiation resolution entirely.
            return this._connectFromPrior(transport, validatePrior(options.prior), options);
        }
        // The configured versionNegotiation mode decides the era.
        const negotiation = resolveVersionNegotiation(this._versionNegotiation, this._supportedProtocolVersionsOption);
        if (negotiation.kind !== 'legacy') {
            return this._connectNegotiated(transport, negotiation, options);
        }
        return this._connectPlainLegacy(transport, options);
    }

    /**
     * Plain legacy connect — the pinned 2025 sequence, byte-untouched. The
     * `mode: 'legacy'` connect body, shared with the `prior` legacy verdict.
     */
    private async _connectPlainLegacy(transport: Transport, options?: RequestOptions): Promise<void> {
        await super.connect(transport);
        // When transport sessionId is already set this means we are trying to reconnect.
        // Restore the protocol version negotiated during the original initialize handshake
        // so HTTP transports include the required mcp-protocol-version header, but skip re-init.
        if (transport.sessionId !== undefined) {
            const negotiatedProtocolVersion = this._negotiatedProtocolVersion;
            if (negotiatedProtocolVersion !== undefined) {
                // Resuming keeps the original negotiation: the instance still
                // holds the negotiated version (and with it the wire era) —
                // only the new transport needs the header pushed again.
                transport.setProtocolVersion?.(negotiatedProtocolVersion);
            }
            return;
        }
        // Fresh connect: per-connection state left over from a previous
        // connection must not survive into a new handshake. Clearing it puts
        // the instance back in the pre-negotiation phase, so the initialize
        // exchange below rides the bootstrap method pins (legacy era) instead
        // of a dead session's era. Without this, an instance that once
        // negotiated a modern era could never re-run a fresh handshake:
        // `initialize` is physically absent from the modern registry. (The
        // resume branch above keeps it instead.)
        this._resetConnectionState();
        await this._legacyHandshake(transport, options);
    }

    /**
     * The 2025 `initialize` handshake — the body of the plain legacy connect and
     * the `'auto'`-mode fallback path (same `initialize` body, zero 2026 headers;
     * on the stdio sibling path it opens the session child's fresh pipe, in the
     * in-place modes it rides the probed connection). Callers clear the negotiated protocol version before
     * the handshake; its completion sets the negotiated (legacy) version.
     */
    private async _legacyHandshake(transport: Transport, options?: RequestOptions): Promise<void> {
        // initialize is a legacy-era handshake: only the legacy subset of the
        // supported versions is ever offered or accepted here — a 2026-era
        // revision is negotiated exclusively via server/discover.
        const legacyVersions = legacyProtocolVersions(this._supportedProtocolVersions);
        try {
            const offeredVersion = legacyVersions[0];
            if (offeredVersion === undefined) {
                throw new SdkError(
                    SdkErrorCode.EraNegotiationFailed,
                    'Cannot run the initialize handshake: supportedProtocolVersions contains no pre-2026-07-28 protocol version'
                );
            }
            const result = await this.request(
                {
                    method: 'initialize',
                    params: {
                        protocolVersion: offeredVersion,
                        capabilities: this._capabilities,
                        clientInfo: this._clientInfo
                    }
                },
                options
            );

            if (result === undefined) {
                throw new Error(`Server sent invalid initialize result: ${result}`);
            }

            if (!legacyVersions.includes(result.protocolVersion)) {
                throw new Error(`Server's protocol version is not supported: ${result.protocolVersion}`);
            }

            this._serverCapabilities = result.capabilities;
            this._serverVersion = result.serverInfo;
            this._cache.setServerIdentity(this._deriveServerIdentity(transport));
            // HTTP transports must set the protocol version in each header after initialization.
            if (transport.setProtocolVersion) {
                transport.setProtocolVersion(result.protocolVersion);
            }

            this._instructions = result.instructions;

            await this.notification({
                method: 'notifications/initialized'
            });

            // Handshake completion: the negotiated version becomes the
            // instance's connection state, and with it the wire era for
            // everything this connection sends/receives from here on (the
            // negotiated version cashes out as the negotiated wire ERA —
            // Q1-SD1). Set AFTER the initialized notification: the initialize
            // EXCHANGE is the legacy handshake by definition and completes on
            // that era.
            this._negotiatedProtocolVersion = result.protocolVersion;

            // Set up list changed handlers now that we know server capabilities
            if (this._listChangedConfig) {
                this._setupListChangedHandlers(this._listChangedConfig);
            }
        } catch (error) {
            // Disconnect if initialization fails.
            void this.close();
            throw error;
        }
    }

    /**
     * Negotiated connect (mode `'auto'` or `{ pin }`): probe with `server/discover`
     * before the Protocol machinery attaches — on a disposable sibling process for
     * the SDK's stdio transport, in place otherwise — then either establish the
     * modern era or perform the plain legacy handshake.
     */
    private async _connectNegotiated(
        transport: Transport,
        negotiation: Extract<ResolvedVersionNegotiation, { kind: 'auto' | 'pin' }>,
        options?: RequestOptions
    ): Promise<void> {
        // Session-resuming reconnect: restore the previously negotiated version,
        // never re-probe mid-session.
        if (transport.sessionId !== undefined) {
            await super.connect(transport);
            const negotiatedProtocolVersion = this._negotiatedProtocolVersion;
            if (negotiatedProtocolVersion !== undefined && transport.setProtocolVersion) {
                transport.setProtocolVersion(negotiatedProtocolVersion);
            }
            return;
        }

        // Fresh connect: stale connection state must not survive into a new
        // negotiation — every fresh negotiated connect re-runs the probe.
        this._resetConnectionState();

        const extensionsReady = extensionStateOf(this)?.ready;
        if (extensionsReady !== undefined) {
            // Closing an unstarted transport records nothing, so watch its close() right up to the probe.
            const originalClose = transport.close;
            let closed = false;
            try {
                await new Promise((resolve, reject) => {
                    transport.close = () => {
                        closed = true;
                        reject(callerCloseAbortError());
                        return originalClose.call(transport);
                    };
                    extensionsReady.then(resolve, reject);
                });
            } finally {
                transport.close = originalClose;
            }
            if (closed) throw callerCloseAbortError();
        }

        let result: Awaited<ReturnType<typeof negotiateEra>>;
        try {
            const transportKind = detectProbeTransportKind(transport);
            const baseDeps = {
                clientInfo: this._clientInfo,
                capabilities: this._capabilities,
                environment: detectProbeEnvironment(),
                defaultTimeoutMs: options?.timeout ?? DEFAULT_REQUEST_TIMEOUT_MSEC
            };
            // The SDK's stdio transport probes on a disposable sibling process,
            // so the caller's transport spends its one child life on the
            // session, never on the probe. Stdio-shaped transports without
            // readable spawn parameters (and HTTP) probe in place, as before.
            const stdioParams = transportKind === 'stdio' ? readStdioServerParams(transport) : undefined;
            result =
                stdioParams === undefined
                    ? await negotiateEra(negotiation, { ...baseDeps, transport, transportKind })
                    : await negotiateStdioViaSibling(negotiation, transport, stdioParams, baseDeps);
        } catch (error) {
            // Typed connect error — close the channel like a failed initialize does.
            await transport.close().catch(() => {});
            // The cleanup close has settled: any re-delivery of a spent
            // mid-probe close has happened by now, so the spent-close guard
            // must not outlive it — on transports whose close() never re-fires
            // onclose (stdio), an armed guard would swallow the next GENUINE
            // close after a restart.
            disarmSpentCloseGuard(transport);
            throw error;
        }

        // Success path: no cleanup close ever runs here, so no re-delivery of a
        // spent mid-window close is coming — disarm any guard NOW, before
        // Protocol chains the handler slot, or an in-place negotiation that
        // succeeded after a same-tick reply-then-close would carry the armed
        // skip into the live session and swallow its first genuine close.
        disarmSpentCloseGuard(transport);

        await super.connect(transport);

        if (result.era === 'legacy') {
            // Conservative fallback: the in-place probing modes run the plain
            // legacy handshake on the probed connection; the sibling path runs
            // it as the session child's first exchange (the probe never touched
            // the transport version slot either way).
            await this._legacyHandshake(transport, options);
            return;
        }

        this._serverCapabilities = result.discover.capabilities;
        this._serverVersion = serverInfoFromDiscover(result.discover);
        this._cache.setServerIdentity(this._deriveServerIdentity(transport));
        this._instructions = result.discover.instructions;
        this._discoverResult = result.discover;
        // Modern selection: the same connection state the legacy handshake completion sets.
        this._negotiatedProtocolVersion = result.version;
        // The single setProtocolVersion call site on this path, mirroring the legacy path after initialize.
        if (transport.setProtocolVersion) {
            transport.setProtocolVersion(result.version);
        }
        // The modern era has no notifications/initialized; list-changed handlers
        // are configured straight from the advertised capabilities. On a modern
        // connection the configured handlers are fed by an auto-opened
        // subscriptions/listen stream (the modern era never delivers change
        // notifications unsolicited); on a legacy connection they fire on the
        // 2025-era unsolicited notifications, no listen needed.
        if (this._listChangedConfig) {
            const config = this._listChangedConfig;
            // Compute configured ∩ server-advertised ONCE and use that single
            // value for BOTH handler registration and the auto-open filter, so
            // a configured-but-not-advertised type is neither subscribed to
            // nor handled (the two stay in lockstep).
            const advertised = this._serverCapabilities;
            const effective: ListChangedHandlers = {
                ...(config.tools && advertised?.tools?.listChanged && { tools: config.tools }),
                ...(config.prompts && advertised?.prompts?.listChanged && { prompts: config.prompts }),
                ...(config.resources && advertised?.resources?.listChanged && { resources: config.resources })
            };
            // Handler registration validates the per-type options and can
            // throw on misconfiguration; the modern connection IS established
            // at this point and is fully usable without listChanged handlers,
            // so a misconfiguration surfaces via onerror and connect resolves
            // (matching the auto-open soft-fail posture). When registration
            // fails the auto-open is SKIPPED — opening a listen stream for
            // types whose handler never registered would consume a server
            // slot to deliver notifications nothing handles.
            let handlersRegistered = true;
            try {
                this._setupListChangedHandlers(effective);
            } catch (error) {
                handlersRegistered = false;
                this.onerror?.(error instanceof Error ? error : new Error(String(error)));
            }
            const filter: SubscriptionFilter = handlersRegistered
                ? {
                      ...(effective.tools && { toolsListChanged: true as const }),
                      ...(effective.prompts && { promptsListChanged: true as const }),
                      ...(effective.resources && { resourcesListChanged: true as const })
                  }
                : {};
            if (Object.keys(filter).length > 0) {
                // A failed auto-open MUST NOT fail connect: the modern
                // connection is fully usable without a listen stream (the
                // server may not support it, or refuse on capacity). Surface
                // via onerror; the consumer can call listen() later.
                //
                // listen() binds RequestOptions.signal to the SUBSCRIPTION
                // lifetime, so connect()'s signal must NOT be forwarded
                // verbatim — a connect-scoped `AbortSignal.timeout(30_000)`
                // would silently tear the auto-opened stream down the moment
                // it fires after connect has resolved. But connect()'s signal
                // MUST still cancel the in-connect ack WAIT (otherwise an
                // aborted connect blocks here for the full ack timeout).
                // Derived one-shot: bound to connect()'s signal only for the
                // duration of the listen() await; the listener is removed in
                // `finally` so the auto-opened subscription outlives connect's
                // signal.
                const ackAbort = new AbortController();
                const onConnectAbort = (): void => ackAbort.abort(options?.signal?.reason);
                // Handle the already-aborted case (aborted between the
                // discover leg resolving and now): the listener never fires
                // for a past event.
                if (options?.signal?.aborted) onConnectAbort();
                options?.signal?.addEventListener('abort', onConnectAbort);
                try {
                    this._autoOpenedSubscription = await this.listen(filter, {
                        timeout: options?.timeout,
                        signal: ackAbort.signal
                    });
                } catch (error) {
                    // Connect-signal abort during the ack wait propagates as a
                    // connect() rejection (caller asked to abort connect). The
                    // transport is already started, so close it before
                    // rethrowing — a connect() rejection MUST NOT leave a
                    // half-open connection. A server-side refusal stays a
                    // soft onerror (connect succeeds, no listen stream).
                    if (options?.signal?.aborted) {
                        await this.close().catch(() => {});
                        throw error;
                    }
                    this.onerror?.(error instanceof Error ? error : new Error(String(error)));
                } finally {
                    options?.signal?.removeEventListener('abort', onConnectAbort);
                }
            }
        }
    }

    /**
     * Connect from a validated {@linkcode PriorDiscovery}: the modern arm
     * adopts the `DiscoverResult` (zero round trips; `EraNegotiationFailed`
     * on no 2026-07-28+ overlap), the legacy arm runs the plain legacy connect.
     */
    private async _connectFromPrior(transport: Transport, prior: PriorDiscovery, options?: RequestOptions): Promise<void> {
        if (prior.kind === 'legacy') {
            // Known-legacy verdict: byte-identical to a mode: 'legacy' connect.
            return this._connectPlainLegacy(transport, options);
        }
        const discover = prior.discover;
        this._resetConnectionState();

        const explicit = this._supportedProtocolVersionsOption;
        const clientModern =
            explicit && modernProtocolVersions(explicit).length > 0 ? modernProtocolVersions(explicit) : SUPPORTED_MODERN_PROTOCOL_VERSIONS;
        const version = clientModern.find(v => discover.supportedVersions.includes(v));
        if (version === undefined) {
            throw new SdkError(
                SdkErrorCode.EraNegotiationFailed,
                'connect({ prior }) with a modern verdict requires a 2026-07-28+ mutual protocol version; the supplied DiscoverResult and ' +
                    "this client's supportedProtocolVersions have no modern overlap. For a server known to be legacy, pass " +
                    "prior: { kind: 'legacy' } to skip the probe and initialize directly, or use " +
                    "versionNegotiation: { mode: 'auto' } to re-probe with legacy fallback."
            );
        }

        await super.connect(transport);

        this._discoverResult = discover;
        this._serverCapabilities = discover.capabilities;
        this._serverVersion = serverInfoFromDiscover(discover);
        this._cache.setServerIdentity(this._deriveServerIdentity(transport));
        this._instructions = discover.instructions;
        this._negotiatedProtocolVersion = version;
        transport.setProtocolVersion?.(version);

        // No auto-opened listen stream on this path (request-only workers).
        if (this._listChangedConfig) {
            try {
                this._setupListChangedHandlers(this._listChangedConfig);
            } catch (error) {
                this.onerror?.(error instanceof Error ? error : new Error(String(error)));
            }
        }
    }

    /**
     * After initialization has completed, this will be populated with the server's reported capabilities.
     */
    getServerCapabilities(): ServerCapabilities | undefined {
        return this._serverCapabilities;
    }

    /**
     * The connected server's self-reported name and version, when it
     * identified itself: required on the legacy `initialize` result; a spec
     * SHOULD in the discover result's `_meta` on 2026-07-28, so a successful
     * modern connect against an anonymous server leaves this `undefined`.
     */
    getServerVersion(): Implementation | undefined {
        return this._serverVersion;
    }

    /**
     * The connected server's identity for response-cache partitioning. The
     * `serverInfo` `name@version` pair when available (required on
     * `initialize`; a SHOULD in the discover result's `_meta` since spec PR
     * #3002); falls back to the transport's `sessionId`, then to a
     * per-connection surrogate. The surrogate matters since #3002 made
     * identity optional: without it, two identity-less servers reached over
     * sessionId-less transports would share the cache's pre-connect `''`
     * partition and read each other's entries — no stable identity means no
     * cross-connection cache reuse. The value itself is server-controlled —
     * the collision-safety of the storage partition comes from
     * {@linkcode ClientResponseCache}'s JSON-array encoding around it, not
     * from any character it does or does not contain.
     */
    private _deriveServerIdentity(transport: Transport): string {
        const v = this._serverVersion;
        if (v !== undefined) return `${v.name}@${v.version}`;
        return transport.sessionId ?? `anonymous:${Date.now()}-${Math.random().toString(36).slice(2)}`;
    }

    /**
     * After initialization has completed, this will be populated with the protocol version negotiated
     * during the initialize handshake. When manually reconstructing a transport for reconnection, pass this
     * value to the new transport so it continues sending the required `mcp-protocol-version` header.
     */
    getNegotiatedProtocolVersion(): string | undefined {
        return this._negotiatedProtocolVersion;
    }

    /**
     * After initialization has completed, this returns the protocol era of the
     * connection: `'modern'` when the connection negotiated a 2026-07-28+
     * revision (via `server/discover`), `'legacy'` for the 2025-era
     * `initialize` handshake, or `undefined` before the connection is
     * established.
     */
    getProtocolEra(): ProtocolEra | undefined {
        const version = this._negotiatedProtocolVersion;
        if (version === undefined) return undefined;
        return isModernProtocolVersion(version) ? 'modern' : 'legacy';
    }

    /**
     * After initialization has completed, this may be populated with information about the server's instructions.
     */
    getInstructions(): string | undefined {
        return this._instructions;
    }

    /**
     * The {@linkcode DiscoverResult} from the last `'auto'`/pinned probe,
     * {@linkcode discover} call, or `connect({ prior })` that adopted a
     * modern verdict (a legacy verdict leaves this `undefined` — there is no
     * `DiscoverResult` on that path). Persistable via `JSON.stringify`; wrap
     * as `{ kind: 'modern', discover }` and feed to {@linkcode ConnectOptions}
     * `prior`.
     */
    getDiscoverResult(): DiscoverResult | undefined {
        return this._discoverResult;
    }

    protected assertCapabilityForMethod(method: RequestMethod | string): void {
        switch (method as ClientRequest['method']) {
            // Deprecated as of protocol version 2026-07-28 (SEP-2577); remains
            // functional during the deprecation window (at least twelve months).
            case 'logging/setLevel': {
                if (!this._serverCapabilities?.logging) {
                    throw new SdkError(SdkErrorCode.CapabilityNotSupported, `Server does not support logging (required for ${method})`);
                }
                break;
            }

            case 'prompts/get':
            case 'prompts/list': {
                if (!this._serverCapabilities?.prompts) {
                    throw new SdkError(SdkErrorCode.CapabilityNotSupported, `Server does not support prompts (required for ${method})`);
                }
                break;
            }

            case 'resources/list':
            case 'resources/templates/list':
            case 'resources/read':
            case 'resources/subscribe':
            case 'resources/unsubscribe': {
                if (!this._serverCapabilities?.resources) {
                    throw new SdkError(SdkErrorCode.CapabilityNotSupported, `Server does not support resources (required for ${method})`);
                }

                if (method === 'resources/subscribe' && !this._serverCapabilities.resources.subscribe) {
                    throw new SdkError(
                        SdkErrorCode.CapabilityNotSupported,
                        `Server does not support resource subscriptions (required for ${method})`
                    );
                }

                break;
            }

            case 'tools/call':
            case 'tools/list': {
                if (!this._serverCapabilities?.tools) {
                    throw new SdkError(SdkErrorCode.CapabilityNotSupported, `Server does not support tools (required for ${method})`);
                }
                break;
            }

            case 'completion/complete': {
                if (!this._serverCapabilities?.completions) {
                    throw new SdkError(SdkErrorCode.CapabilityNotSupported, `Server does not support completions (required for ${method})`);
                }
                break;
            }

            case 'initialize': {
                // No specific capability required for initialize
                break;
            }

            case 'server/discover': {
                // No specific capability required for discover (protocol revision
                // 2026-07-28; servers on that revision MUST implement it)
                break;
            }

            case 'ping': {
                // No specific capability required for ping
                break;
            }
        }
    }

    protected assertNotificationCapability(method: NotificationMethod | string): void {
        switch (method as ClientNotification['method']) {
            // Deprecated as of protocol version 2026-07-28 (SEP-2577); remains
            // functional during the deprecation window (at least twelve months).
            case 'notifications/roots/list_changed': {
                if (!this._capabilities.roots?.listChanged) {
                    throw new SdkError(
                        SdkErrorCode.CapabilityNotSupported,
                        `Client does not support roots list changed notifications (required for ${method})`
                    );
                }
                break;
            }

            case 'notifications/initialized': {
                // No specific capability required for initialized
                break;
            }

            case 'notifications/cancelled': {
                // Cancellation notifications are always allowed
                break;
            }

            case 'notifications/progress': {
                // Progress notifications are always allowed
                break;
            }
        }
    }

    /**
     * Installs middleware around a core request only a client sends, such as
     * `tools/call`. `await next(request, call)` sends it and yields the result;
     * what the middleware returns goes to the caller. `call`
     * holds the request options. A response-cache hit sends nothing and runs
     * no middleware. `initialize`, `server/discover` and `subscriptions/listen`
     * throw a `TypeError`.
     *
     * Experimental: may change in a minor release while the extensions SEPs settle.
     *
     * @returns A function that removes the middleware.
     * @experimental
     */
    override use<M extends ClientOutgoingMethod, F extends OutgoingRequestMiddleware<M> = OutgoingRequestMiddleware<M>>(
        method: M,
        middleware: F
    ): () => void;
    /**
     * Installs middleware around the handler for a request this client
     * receives, including `ping` and custom methods. See `Protocol.use`.
     *
     * @returns A function that removes the middleware.
     * @experimental
     */
    override use(method: RequestMethod | (string & {}), middleware: RequestMiddleware<ClientContext>): () => void;
    override use(method: string, middleware: unknown): () => void {
        const remove = super.use(method, middleware as RequestMiddleware<ClientContext>);
        this._cache.keepLocal(method);
        return remove;
    }

    protected override _middlewareDirection(method: string): 'incoming' | 'outgoing' {
        return isClientOutgoingMethod(method) ? 'outgoing' : 'incoming';
    }

    protected override assertMiddlewareMethod(method: string): void {
        assertWrappable('client', method);
    }

    protected assertRequestHandlerCapability(method: string): void {
        switch (method) {
            // Deprecated as of protocol version 2026-07-28 (SEP-2577); remains
            // functional during the deprecation window (at least twelve months).
            case 'sampling/createMessage': {
                if (!this._capabilities.sampling) {
                    throw new SdkError(
                        SdkErrorCode.CapabilityNotSupported,
                        `Client does not support sampling capability (required for ${method})`
                    );
                }
                break;
            }

            case 'elicitation/create': {
                if (!this._capabilities.elicitation) {
                    throw new SdkError(
                        SdkErrorCode.CapabilityNotSupported,
                        `Client does not support elicitation capability (required for ${method})`
                    );
                }
                break;
            }

            // Deprecated as of protocol version 2026-07-28 (SEP-2577); remains
            // functional during the deprecation window (at least twelve months).
            case 'roots/list': {
                if (!this._capabilities.roots) {
                    throw new SdkError(
                        SdkErrorCode.CapabilityNotSupported,
                        `Client does not support roots capability (required for ${method})`
                    );
                }
                break;
            }

            case 'ping': {
                // No specific capability required for ping
                break;
            }
        }
    }

    async ping(options?: RequestOptions): Promise<EmptyResult> {
        return this.request({ method: 'ping' }, options);
    }

    /**
     * Send `server/discover` (2026-07-28+) and record the result for
     * {@linkcode getDiscoverResult}.
     */
    async discover(options?: RequestOptions): Promise<DiscoverResult> {
        const result = await this._requestWithSchema({ method: 'server/discover' }, DiscoverResultSchema, options);
        this._discoverResult = result;
        return result;
    }

    /** Requests argument autocompletion suggestions from the server for a prompt or resource. */
    async complete(params: CompleteRequest['params'], options?: RequestOptions): Promise<CompleteResult> {
        return this.request({ method: 'completion/complete', params }, options);
    }

    /**
     * Sets the minimum severity level for log messages sent by the server.
     *
     * @deprecated Deprecated as of protocol version 2026-07-28 (SEP-2577).
     * Remains functional during the deprecation window (at least twelve months).
     * Migrate to stderr logging (STDIO servers) or OpenTelemetry.
     */
    async setLoggingLevel(level: LoggingLevel, options?: RequestOptions): Promise<EmptyResult> {
        return this.request({ method: 'logging/setLevel', params: { level } }, options);
    }

    /** Retrieves a prompt by name from the server, passing the given arguments for template substitution. */
    async getPrompt(params: GetPromptRequest['params'], options?: RequestOptions): Promise<GetPromptResult> {
        return this.request({ method: 'prompts/get', params }, options);
    }

    /**
     * Lists available prompts.
     *
     * Called without a `cursor` (the common case), this walks every page and
     * returns the complete aggregated list with no `nextCursor`; the
     * aggregate is also written to the {@linkcode ResponseCacheStore}. Pass an
     * explicit `{ cursor }` to fetch a single page and walk pagination
     * yourself — the per-page path returns the server's raw page (with
     * `nextCursor` for the next call) and does not write the response cache.
     * The auto-aggregate path is capped by
     * {@linkcode ClientOptions | ClientOptions.listMaxPages} (default 64); the per-page path
     * is not.
     *
     * Returns an empty list if the server does not advertise prompts capability
     * (or throws if {@linkcode ClientOptions.enforceStrictCapabilities} is enabled).
     *
     * @example
     * ```ts source="./client.examples.ts#Client_listPrompts_pagination"
     * // No cursor → all pages aggregated for you.
     * const { prompts } = await client.listPrompts();
     * console.log(
     *     'Available prompts:',
     *     prompts.map(p => p.name)
     * );
     * ```
     */
    async listPrompts(params?: ListPromptsRequest['params'], options?: CacheableRequestOptions): Promise<ListPromptsResult> {
        if (!this._serverCapabilities?.prompts && !this._enforceStrictCapabilities) {
            // Respect capability negotiation: server does not support prompts
            instanceLogger(this).debug?.(
                'Client.listPrompts() called but server does not advertise prompts capability - returning empty list'
            );
            return { prompts: [] };
        }
        if (params?.cursor !== undefined) {
            return this.request({ method: 'prompts/list', params }, options);
        }
        const hit = await this._serveFromCache<ListPromptsResult>('prompts/list', undefined, options);
        if (hit !== undefined) return hit;
        return this._listAllPages<ListPromptsResult>('prompts/list', params, options, r => r.prompts);
    }

    /**
     * Lists available resources.
     *
     * Called without a `cursor` (the common case), this walks every page and
     * returns the complete aggregated list with no `nextCursor`; the
     * aggregate is also written to the {@linkcode ResponseCacheStore}. Pass an
     * explicit `{ cursor }` to fetch a single page and walk pagination
     * yourself — the per-page path returns the server's raw page (with
     * `nextCursor` for the next call) and does not write the response cache.
     * The auto-aggregate path is capped by
     * {@linkcode ClientOptions | ClientOptions.listMaxPages} (default 64); the per-page path
     * is not.
     *
     * Returns an empty list if the server does not advertise resources capability
     * (or throws if {@linkcode ClientOptions.enforceStrictCapabilities} is enabled).
     *
     * @example
     * ```ts source="./client.examples.ts#Client_listResources_pagination"
     * // No cursor → all pages aggregated for you.
     * const { resources } = await client.listResources();
     * console.log(
     *     'Available resources:',
     *     resources.map(r => r.name)
     * );
     * ```
     */
    async listResources(params?: ListResourcesRequest['params'], options?: CacheableRequestOptions): Promise<ListResourcesResult> {
        if (!this._serverCapabilities?.resources && !this._enforceStrictCapabilities) {
            // Respect capability negotiation: server does not support resources
            instanceLogger(this).debug?.(
                'Client.listResources() called but server does not advertise resources capability - returning empty list'
            );
            return { resources: [] };
        }
        if (params?.cursor !== undefined) {
            return this.request({ method: 'resources/list', params }, options);
        }
        const hit = await this._serveFromCache<ListResourcesResult>('resources/list', undefined, options);
        if (hit !== undefined) return hit;
        return this._listAllPages<ListResourcesResult>('resources/list', params, options, r => r.resources);
    }

    /**
     * Lists available resource URI templates for dynamic resources.
     *
     * Called without a `cursor`, this walks every page and returns the
     * complete aggregated list with no `nextCursor`; the aggregate is
     * also written to the {@linkcode ResponseCacheStore}. Pass an explicit
     * `{ cursor }` to fetch a single page — see
     * {@linkcode listResources | listResources()} for the per-page contract.
     *
     * Returns an empty list if the server does not advertise resources capability
     * (or throws if {@linkcode ClientOptions.enforceStrictCapabilities} is enabled).
     */
    async listResourceTemplates(
        params?: ListResourceTemplatesRequest['params'],
        options?: CacheableRequestOptions
    ): Promise<ListResourceTemplatesResult> {
        if (!this._serverCapabilities?.resources && !this._enforceStrictCapabilities) {
            // Respect capability negotiation: server does not support resources
            instanceLogger(this).debug?.(
                'Client.listResourceTemplates() called but server does not advertise resources capability - returning empty list'
            );
            return { resourceTemplates: [] };
        }
        if (params?.cursor !== undefined) {
            return this.request({ method: 'resources/templates/list', params }, options);
        }
        const hit = await this._serveFromCache<ListResourceTemplatesResult>('resources/templates/list', undefined, options);
        if (hit !== undefined) return hit;
        return this._listAllPages<ListResourceTemplatesResult>('resources/templates/list', params, options, r => r.resourceTemplates);
    }

    /**
     * Walk every page of a paginated list verb, aggregate, and write ONE
     * entry to the response cache. Internal — backs the public `list*`
     * methods' no-`cursor` auto-aggregate path. Page 1's result object is
     * mutated in place (its items array is extended; `nextCursor` is
     * cleared); page-1 metadata (`ttlMs`, `cacheScope`, `_meta`) is preserved.
     * A page with the same items and `nextCursor` as the previous page ends the walk;
     * {@linkcode ClientOptions.listMaxPages} is a hard cap — hitting it
     * throws, so a partial aggregate is never cached. The
     * captured-generation guard skips the write when a `list_changed` landed
     * mid-walk, so the eviction is never overwritten by a stale aggregate.
     * `finalize` runs on the complete aggregate before the cache write — the
     * SEP-2243 invalid-`x-mcp-header` exclusion hooks here so the cached
     * `tools/list` entry is already filtered.
     *
     * The caller's `baseParams` (everything except `cursor`) is threaded into
     * every page request — page 1 sends `{...baseParams}`, later pages
     * `{...baseParams, cursor}` — so a typed, documented `_meta` (e.g. W3C
     * trace context) supplied to the public `list*()` reaches every wire
     * request the walk issues.
     */
    private async _listAllPages<R extends { nextCursor?: string }>(
        method: RequestMethod,
        baseParams: { readonly [key: string]: unknown } | undefined,
        options: CacheableRequestOptions | undefined,
        items: (result: R) => unknown[],
        finalize?: (acc: R) => void
    ): Promise<R> {
        // `'bypass'` is the no-touch path: the cache is neither read nor
        // written, so the substrate is byte-untouched (the `tools/list`
        // derived index keeps whatever it held).
        const bypass = options?.cacheMode === 'bypass';
        // Capture the eviction generation BEFORE page 1: a `list_changed` that
        // lands mid-walk bumps the counter, and the terminal `write` skips
        // when it observes the bump (the result still returns to the caller —
        // it just is not cached).
        const generation = this._cache.captureGeneration(method);
        const epoch = tokenTrackerOf(this.transport)?.epoch();
        const fetchPage = (cursor: string | undefined): Promise<R> => {
            const params = cursor === undefined ? baseParams && { ...baseParams } : { ...baseParams, cursor };
            return this.request({ method, ...(params && { params }) }, options) as Promise<R>;
        };
        const acc = await this._walkPages(method, fetchPage, items);
        // delete, not `= undefined`: the cache's JSON codec drops
        // explicit-undefined properties, so only absence keeps
        // `'nextCursor' in result` identical between wire and cache hit.
        delete acc.nextCursor;
        finalize?.(acc);
        if (bypass) return acc;
        // The aggregate is ALWAYS written: even when the resolved TTL is ≤0
        // the entry is stored already-stale (mcp.d's `retainForSchema`
        // posture) so the `tools/list`-derived index keeps working regardless,
        // while the freshness gate in `_serveFromCache` never serves it.
        // Page-1 carries the result-level `ttlMs`/`cacheScope` (`acc` IS the
        // mutated page-1 object).
        if (this._cache.localFollowsToken(method)) await this._observeToken(options);
        await this._cache.write(method, acc, generation, this._freshness(acc), epoch);
        return acc;
    }

    // Every page's items appended to page 1's: `listMaxPages` caps the walk, a page repeating the one before ends it.
    private async _walkPages<R extends { nextCursor?: string }>(
        method: string,
        fetchPage: (cursor: string | undefined) => Promise<R>,
        items: (result: R) => unknown[]
    ): Promise<R> {
        const acc = await fetchPage(undefined);
        let cursor = acc.nextCursor;
        let previous = acc;
        let pages = 1;
        while (cursor !== undefined) {
            if (this._listMaxPages !== 0 && pages >= this._listMaxPages) {
                throw new SdkError(
                    SdkErrorCode.ListPaginationExceeded,
                    `${method}: exceeded listMaxPages (${this._listMaxPages}); server pagination did not terminate`,
                    { method, listMaxPages: this._listMaxPages }
                );
            }
            const page = await fetchPage(cursor);
            // Same items and same cursor as the page before: the server made no progress.
            if (page.nextCursor === cursor && JSON.stringify(items(page)) === JSON.stringify(items(previous))) break;
            items(acc).push(...items(page));
            previous = page;
            cursor = page.nextCursor;
            pages++;
        }
        return acc;
    }

    /**
     * Compute the {@linkcode ClientResponseCache.write} freshness payload from
     * a cacheable result body. The single seam through which the client reads
     * `ttlMs`/`cacheScope` (mcp.d's `cachedFetch` engine). The fields pass
     * through the loose result schema, so they are read off the runtime body;
     * a missing `ttlMs` falls back to
     * {@linkcode ClientOptions | ClientOptions.defaultCacheTtlMs}; an explicit server-sent
     * `ttlMs` (including `0` — the spec's "immediately stale") is honoured
     * as-is. The default of `0` means `expiresAt === now()` ⇒ never served,
     * only stored. A missing `cacheScope` is treated as `'private'` — the
     * spec's `'public'` grant ("any client … MAY serve to any user") is too
     * strong to infer by default, and matches this SDK's server-side stamp
     * default.
     */
    private _freshness(result: unknown, params?: string): { expiresAt: number; scope: CacheScope; params?: string } {
        const body = result as { ttlMs?: unknown; cacheScope?: unknown };
        const ttlMs = typeof body.ttlMs === 'number' ? body.ttlMs : this._defaultCacheTtlMs;
        const scope: CacheScope = body.cacheScope === 'public' ? 'public' : 'private';
        // Clamp at 24h (`MAX_CACHE_TTL_MS`) so a server cannot pin an entry
        // indefinitely; floor at 0 so a negative `ttlMs` is treated as
        // immediately stale (the spec's absent-or-≤0 rule).
        return { expiresAt: this._cache.now() + Math.min(Math.max(0, ttlMs), MAX_CACHE_TTL_MS), scope, params };
    }

    /**
     * The cache-serving front of every cacheable verb (mcp.d's `cachedFetch`
     * read half): under `cacheMode: 'use'` (the default), a fresh held entry
     * is served and the round trip is skipped. `'refresh'` and `'bypass'`
     * always fetch (the caller decides whether to write). Freshness and
     * decoding live in {@linkcode ClientResponseCache.read}; every hit is
     * freshly parsed, so the caller owns it outright. A custom store
     * whose `get()` rejects is routed to `onerror` and treated as a miss —
     * cache bookkeeping never blocks a request from reaching the wire.
     */
    private async _serveFromCache<R>(
        method: string,
        params: string | undefined,
        options: CacheableRequestOptions | undefined
    ): Promise<R | undefined> {
        if (options?.cacheMode === 'bypass' || options?.cacheMode === 'refresh') return undefined;
        const tracker = tokenTrackerOf(this.transport);
        const hit = await this._cache
            .read(method, params, tracker && (() => currentEpoch(tracker, options)))
            .catch(error => void this._reportStoreError(error));
        if (hit !== undefined) {
            // A pre-aborted caller signal must reject the same way it would on
            // the wire path (`Protocol.request()` wraps an already-aborted
            // signal as `SdkError(RequestTimeout, reason)`); without this guard
            // a cache hit would resolve successfully and silently swallow the
            // abort.
            if (options?.signal?.aborted) {
                const reason = options.signal.reason;
                throw reason instanceof SdkError ? reason : new SdkError(SdkErrorCode.RequestTimeout, String(reason));
            }
            return hit.value as R;
        }
        return undefined;
    }

    // Middleware may answer without a send, which is what normally notices a token change.
    private async _observeToken(options: RequestOptions | undefined): Promise<void> {
        const tracker = tokenTrackerOf(this.transport);
        if (tracker !== undefined) await currentEpoch(tracker, options);
    }

    /** Route a custom-store failure to `onerror` without aborting the surrounding dispatch. */
    private _reportStoreError(e: unknown): void {
        this.onerror?.(e instanceof Error ? e : new Error(String(e)));
    }

    /**
     * Compile a single tool's `outputSchema`. Passed as the compile callback to
     * {@linkcode ClientResponseCache.outputValidator} so the cache class stays
     * free of any validator-provider dependency, and called directly for the
     * `options.toolDefinition` path of {@linkcode callTool} (a one-off
     * caller-supplied definition is compiled in isolation and never enters the
     * cache, so it cannot poison the listed tool of the same name).
     *
     * Returns `undefined` when the tool has no `outputSchema`, or a
     * discriminated `{ok}` result otherwise. SEP-2106: ANY throw from the
     * validator engine — unsupported `$schema` dialect, invalid `pattern`
     * regex, unresolvable `$ref`, or any other engine error — is captured as
     * `{ok: false, compileError}` so one bad schema does not poison the rest
     * of the listing; `callTool()` surfaces it as an `InvalidParams` error
     * before the request. The `{ok}` discriminator (not
     * `compileError !== undefined`) means a custom provider that does
     * `throw undefined` is still treated as a captured failure.
     */
    private _compileOutputValidator(tool: Tool): OutputSchemaCompileResult | undefined {
        if (!tool.outputSchema) return undefined;
        try {
            return { ok: true, validator: this._jsonSchemaValidator.getValidator(tool.outputSchema as JsonSchemaType) };
        } catch (error) {
            return { ok: false, compileError: error };
        }
    }

    /**
     * Resolve the SEP-2243 `x-mcp-header` declaration scan for a tool name.
     *
     * The caller-supplied `toolDefinition` escape hatch wins; otherwise the
     * cached `tools/list` entry (via the cache's `toolDefinition`) is the
     * source. Freshness is the response cache's lifecycle: `list_changed`
     * evicts, otherwise the held schema is the best information available
     * regardless of age, and a stale schema is recovered through the
     * `HEADER_MISMATCH` → evict-refetch-retry path in {@linkcode callTool}.
     * On a miss the call proceeds without `Mcp-Param-*` headers (the spec's
     * "client SHOULD send without custom headers" guidance) and relies on the
     * same recovery.
     */
    private async _resolveXMcpHeaderScan(name: string, override: Tool | undefined): Promise<XMcpHeaderScanResult | undefined> {
        const tool = override ?? (await this._cache.toolDefinition(name));
        return tool === undefined ? undefined : scanXMcpHeaderDeclarations(tool.inputSchema);
    }

    /**
     * Reads the contents of a resource by URI.
     *
     * Honours the result's `ttlMs`/`cacheScope` (SEP-2549): a still-fresh
     * cached body for the same `uri` is returned without a round trip
     * (`cacheMode: 'use'`, the default). The cache key is `{method, uri}`
     * partitioned by the resolved scope — `'private'` (the default when the
     * server omits the field) is stored under this client's
     * {@linkcode ClientOptions | ClientOptions.cachePartition}, so a shared
     * store cannot serve one principal's resource body to another. Unlike the
     * list verbs, a result whose resolved TTL is ≤0 is **not** stored
     * (`resources/read` has no derived index and the URI keyspace is
     * unbounded).
     */
    async readResource(params: ReadResourceRequest['params'], options?: CacheableRequestOptions): Promise<ReadResourceResult> {
        const { result } = await this._readResource(params, options);
        return result;
    }

    // `readResource`, and whether the result came from the response cache.
    private async _readResource(
        params: ReadResourceRequest['params'],
        options: CacheableRequestOptions | undefined
    ): Promise<{ result: ReadResourceResult; cached: boolean }> {
        const hit = await this._serveFromCache<ReadResourceResult>('resources/read', params.uri, options);
        if (hit !== undefined) return { result: hit, cached: true };
        // Capture the per-URI eviction generation BEFORE the request: a
        // `notifications/resources/updated` for this URI arriving while the
        // read is in flight bumps it (via `evictKey`), and the terminal
        // `write` skips so the now-stale body is not re-cached. Same guard as
        // the list verbs' `_listAllPages`, keyed by `{method, uri}`.
        const generation = this._cache.captureGeneration('resources/read', params.uri);
        const epoch = tokenTrackerOf(this.transport)?.epoch();
        const result = await this.request({ method: 'resources/read', params }, options);
        if (options?.cacheMode !== 'bypass') {
            const freshness = this._freshness(result, params.uri);
            if (freshness.expiresAt > this._cache.now()) {
                if (this._cache.localFollowsToken('resources/read')) await this._observeToken(options);
                await this._cache.write('resources/read', result, generation, freshness, epoch);
            } else if (options?.cacheMode === 'refresh') {
                // ttl≤0 → drop any held positive-TTL entry so the next
                // default-mode read fetches fresh — a `'refresh'` that
                // returns ttl≤0 must not leave the previously-warm entry
                // serving stale until its old expiry (mcp.d's `cachedFetch`
                // write half evicts on the no-store branch). Only on the
                // `'refresh'` path: a default-mode miss already proved
                // nothing fresh is held (`_serveFromCache` returned
                // `undefined`), so `evictKey`'s store deletes would be wasted
                // round trips against an async store on a ttl≤0 working set.
                await this._cache.evictKey('resources/read', params.uri);
            }
        }
        return { result, cached: false };
    }

    /** Subscribes to change notifications for a resource. The server must support resource subscriptions. */
    async subscribeResource(params: SubscribeRequest['params'], options?: RequestOptions): Promise<EmptyResult> {
        return this.request({ method: 'resources/subscribe', params }, options);
    }

    /** Unsubscribes from change notifications for a resource. */
    async unsubscribeResource(params: UnsubscribeRequest['params'], options?: RequestOptions): Promise<EmptyResult> {
        return this.request({ method: 'resources/unsubscribe', params }, options);
    }

    /**
     * Opens a `subscriptions/listen` stream (protocol revision 2026-07-28).
     *
     * Resolves once the server's `notifications/subscriptions/acknowledged`
     * arrives (the standard request timeout applies to this ack phase). Change
     * notifications delivered on the stream are dispatched to the existing
     * {@linkcode setNotificationHandler} registrations — the same handlers the
     * 2025-era unsolicited notifications fire on a legacy connection — so
     * `listen()` is era-transparent for consumers that already register those.
     *
     * `close()` tears the subscription down by aborting the listen request's
     * `requestSignal` (closes the SSE stream where the transport honors it)
     * AND sending `notifications/cancelled` referencing the listen request id
     * — both, unconditionally, so any spec-compliant server on any transport
     * sees the cancel. No automatic re-listen — call `listen()` again to
     * re-establish.
     *
     * On a 2025-era connection this throws a typed
     * {@linkcode SdkErrorCode.MethodNotSupportedByProtocolVersion} steering to
     * `resources/subscribe` and `ClientOptions.listChanged` (the legacy
     * unsolicited delivery model still applies there); no transparent shim.
     */
    async listen(filter: SubscriptionFilter, options?: RequestOptions): Promise<McpSubscription> {
        // Connectivity is checked first so a closed instance rejects with
        // NotConnected (no setup or ack timer is started); after close(),
        // `_resetConnectionState` has also cleared the negotiated era, so the
        // era guard alone would surface a misleading
        // MethodNotSupportedByProtocolVersion.
        if (this.transport === undefined) {
            throw new SdkError(SdkErrorCode.NotConnected, 'Not connected');
        }
        const negotiated = this._negotiatedProtocolVersion;
        if (negotiated === undefined || !isModernProtocolVersion(negotiated)) {
            throw new SdkError(
                SdkErrorCode.MethodNotSupportedByProtocolVersion,
                `subscriptions/listen requires a 2026-07-28-era connection (negotiated: ${negotiated ?? 'none'}). ` +
                    'On a 2025-era connection, change notifications are delivered unsolicited: use ClientOptions.listChanged ' +
                    'and resources/subscribe instead.',
                { method: 'subscriptions/listen', protocolVersion: negotiated }
            );
        }

        // Honor RequestOptions.signal exactly as request() does: an
        // already-aborted signal rejects synchronously before any setup, and
        // the rejection is the same `SdkError(RequestTimeout, reason)` wrap
        // request() / `_serveFromCache` apply (unless `reason` is already an
        // SdkError — preserved verbatim).
        if (options?.signal?.aborted) {
            const reason = options.signal.reason;
            throw reason instanceof SdkError ? reason : new SdkError(SdkErrorCode.RequestTimeout, String(reason));
        }

        const requestAbort = new AbortController();
        // The listen request's JSON-RPC id (= the spec's subscription id
        // verbatim). A STRING from a Client-owned counter so it cannot
        // collide with Protocol's numeric `_requestMessageId` counter — the
        // `_onresponse`/`_onnotification` overrides demux by string-id alone.
        const listenId = `listen:${this._nextListenId++}`;

        // Explicit `opening → open → closed` state machine. Every termination
        // path — ack-arrives, ack-timeout, server-cancelled, user-close,
        // stream-end, transport-close, send-failure — funnels through the
        // single `settle` below, which clears the ack timer, transitions
        // state, and resolves/rejects the opening promise exactly once. The
        // cancelled-before-ack / close-before-ack hangs are impossible by
        // construction.
        let state: 'opening' | 'open' | 'closed' = 'opening';
        let ackTimer: ReturnType<typeof setTimeout> | undefined;
        let onCallerAbort: (() => void) | undefined;
        let resolveOpening!: (honored: SubscriptionFilter) => void;
        let rejectOpening!: (error: Error) => void;
        const opening = new Promise<SubscriptionFilter>((resolve, reject) => {
            resolveOpening = resolve;
            rejectOpening = reject;
        });
        // The McpSubscription.closed observation. Resolved exactly once by
        // settle()'s `→ closed` transition; never rejects. When listen()
        // itself rejects (pre-ack) there is no McpSubscription to observe it
        // on — settle() resolves it anyway so nothing dangles.
        let resolveClosed!: (cause: 'local' | 'graceful' | 'remote') => void;
        const closed = new Promise<'local' | 'graceful' | 'remote'>(resolve => {
            resolveClosed = resolve;
        });

        const settle = (outcome: { ack: SubscriptionFilter } | { cause: 'local' | 'graceful' | 'remote'; error?: Error }): void => {
            if (state === 'closed') return;
            const wasOpening = state === 'opening';
            if (ackTimer !== undefined) {
                clearTimeout(ackTimer);
                ackTimer = undefined;
            }
            if ('ack' in outcome) {
                // The single `opening → open` transition; an ack after close
                // hits the `closed` guard above and is a no-op.
                state = 'open';
                resolveOpening(outcome.ack);
                return;
            }
            state = 'closed';
            if (onCallerAbort !== undefined) {
                options?.signal?.removeEventListener('abort', onCallerAbort);
            }
            this._listenState.delete(listenId);
            // Abort the per-request signal so an HTTP SSE reader stops on a
            // remote-initiated close too (server-cancel / stream-end /
            // transport-drop). Idempotent; a no-op on transports that ignore
            // requestSignal. wireTeardown() also aborts on the local paths —
            // harmless redundancy.
            requestAbort.abort();
            resolveClosed(outcome.cause);
            if (wasOpening) {
                rejectOpening(
                    outcome.error ??
                        new SdkError(SdkErrorCode.ConnectionClosed, 'subscriptions/listen closed before the server acknowledged')
                );
            }
        };

        // Wire-level teardown for a locally-initiated close (user close, ack
        // timeout, caller-signal abort). Transport-agnostic: ALWAYS abort the
        // request signal (closes the SSE stream where the transport honors
        // `requestSignal` — HTTP does, stdio does not) AND send
        // `notifications/cancelled` referencing the listen id (which the
        // stdio listen router and any spec-compliant server honor). Sent via
        // `notification()` so the modern auto-envelope is attached exactly as
        // for every other outbound. Idempotent over HTTP — the cancelled
        // notification is a no-op once the stream is gone; correct on every
        // other transport. Not called when the server already terminated.
        const wireTeardown = async (): Promise<void> => {
            requestAbort.abort();
            await this.notification({ method: 'notifications/cancelled', params: { requestId: listenId } }).catch(() => {});
        };

        const close = async (): Promise<void> => {
            if (state === 'closed') return;
            settle({ cause: 'local' });
            await wireTeardown();
        };

        // The per-subscription state is registered BEFORE the request is sent
        // so a synchronously-delivered ack (an in-process transport) cannot
        // race the registration.
        this._listenState.set(listenId, { settle });

        const ackTimeout = options?.timeout ?? DEFAULT_REQUEST_TIMEOUT_MSEC;
        ackTimer = setTimeout(() => {
            settle({
                cause: 'remote',
                error: new SdkError(SdkErrorCode.RequestTimeout, 'subscriptions/listen ack timed out', { timeout: ackTimeout })
            });
            void wireTeardown().catch(() => {});
        }, ackTimeout);

        // RequestOptions.signal aborts the subscription at any point in its
        // lifecycle (mirrors request()'s cancel path). While `opening`, settle
        // rejects the pending listen() promise with the signal's reason; while
        // `open`, it transitions to `closed` (`closed` resolves `'local'`) and
        // tears the wire down. The listener is removed by `settle()` once the
        // subscription has closed.
        if (options?.signal) {
            const callerSignal = options.signal;
            onCallerAbort = () => {
                if (state === 'closed') return;
                const reason = callerSignal.reason;
                settle({ cause: 'local', error: reason instanceof Error ? reason : new Error(String(reason ?? 'Aborted')) });
                void wireTeardown().catch(() => {});
            };
            callerSignal.addEventListener('abort', onCallerAbort, { once: true });
        }

        // Send the listen request directly on the transport. The `_meta`
        // envelope is built via the same `_outboundMetaEnvelope()` seam every
        // other outbound uses (so a future envelope key cannot silently
        // diverge here). `onRequestStreamEnd` feeds the per-request stream's
        // non-deliberate end into the state machine on transports that open
        // one (Streamable HTTP); stdio/InMemory ignore it.
        const jsonrpcRequest: JSONRPCRequest = {
            jsonrpc: '2.0',
            id: listenId,
            method: 'subscriptions/listen',
            params: { _meta: { ...this._outboundMetaEnvelope() }, notifications: filter }
        };
        // The send is NOT serially awaited: `opening` must be the promise
        // listen() suspends on so that a settle() firing while the send is
        // still in flight (ack timeout, transport close, server cancel, a
        // stdio send parked on 'drain') rejects a promise whose handler is
        // already attached — otherwise the rejection escapes as a
        // process-level unhandledRejection the caller cannot prevent, and a
        // send that never settles leaves listen() suspended forever even
        // though the ack timer already fired.
        const routeSendFailure = (error: unknown): void => {
            // Send failure (including a per-request abort fired before
            // response headers — `streamableHttp._send` rethrows with onerror
            // suppressed). `settle()` is idempotent so a locally-aborted send
            // hitting this path after `close()` is a no-op.
            settle({ cause: 'remote', error: error instanceof Error ? error : new Error(String(error)) });
        };
        try {
            this.transport
                .send(jsonrpcRequest, {
                    requestSignal: requestAbort.signal,
                    onRequestStreamEnd: () => settle({ cause: 'remote', error: new Error('subscriptions/listen: stream ended') })
                })
                .catch(routeSendFailure);
        } catch (error) {
            // A synchronous throw from send() (before it returns a promise).
            routeSendFailure(error);
        }

        const honored = await opening;
        return { honoredFilter: honored, close, closed };
    }

    // `clientInternals.openStream`: a request that stays open with no timer, sent directly on the transport as listen() is.
    private _openStream(
        request: { method: string; params: Record<string, unknown> },
        handlers: { onNotification(notification: JSONRPCNotification): void; onEnd(end: StreamEnd): void },
        options?: { headers?: Readonly<Record<string, string>> }
    ): StreamHandle {
        const transport = this.transport;
        if (transport === undefined) {
            throw new SdkError(SdkErrorCode.NotConnected, 'Not connected');
        }
        // A string id from a Client-owned counter, like `listen:N`, so it cannot collide with Protocol's numeric ids.
        const id = `stream:${this._nextStreamId++}`;
        const requestAbort = new AbortController();
        // Unregisters the stream and aborts its request; false when it has already ended.
        const detach = (): boolean => {
            if (!this._streamState.delete(id)) return false;
            requestAbort.abort();
            return true;
        };
        const end = (outcome: StreamEnd): void => {
            if (detach()) handlers.onEnd(outcome);
        };
        // Registered before the send so a synchronously delivered frame or response finds it.
        this._streamState.set(id, { onNotification: handlers.onNotification, end });

        const callerMeta = request.params['_meta'] as Record<string, unknown> | undefined;
        const message: JSONRPCRequest = {
            jsonrpc: '2.0',
            id,
            method: request.method,
            params: { ...request.params, _meta: { ...this._outboundMetaEnvelope(), ...callerMeta } }
        };
        const onSendFailure = (error: unknown): void =>
            end({ cause: 'remote', error: error instanceof Error ? error : new Error(String(error)) });
        try {
            transport
                .send(message, {
                    requestSignal: requestAbort.signal,
                    onRequestStreamEnd: () => end({ cause: 'remote' }),
                    headers: options?.headers
                })
                .catch(onSendFailure);
        } catch (error) {
            onSendFailure(error);
        }

        return {
            id,
            close: async () => {
                if (!detach()) return;
                // As in Protocol.request, the abort is the cancellation on a 2026-07-28 per-request stream; elsewhere the cancel is sent, not awaited.
                if (this.getProtocolEra() !== 'modern' || transport.hasPerRequestStream !== true) {
                    void this.notification({ method: 'notifications/cancelled', params: { requestId: id } }).catch(() => {});
                }
                handlers.onEnd({ cause: 'local' });
            }
        };
    }

    // Runs the `clientInternals.onClose` listeners from a snapshot; a throwing one goes to `onerror` and the rest still run.
    private _runCloseListeners(): void {
        const listeners = [...this._closeListeners];
        for (const listener of listeners) {
            try {
                listener();
            } catch (error) {
                this.onerror?.(error instanceof Error ? error : new Error(String(error)));
            }
        }
    }

    // Ends every live `openStream` request as `remote`: the connection it was sent on is gone.
    private _endStreams(): void {
        // A snapshot, so a stream that an `onEnd` reopens is not ended (and reopened again) by this same loop.
        const live = [...this._streamState.values()];
        for (const stream of live) {
            try {
                stream.end({ cause: 'remote' });
            } catch (error) {
                this.onerror?.(error instanceof Error ? error : new Error(String(error)));
            }
        }
    }

    /**
     * The subscription auto-opened by `ClientOptions.listChanged` on a modern
     * connection — the listen filter is the intersection of the configured
     * sub-options and the server-advertised `listChanged` capabilities.
     * `undefined` on a legacy connection, before connect, or when that
     * intersection is empty (auto-open skipped). Exposed so the consumer can
     * `close()` it.
     */
    get autoOpenedSubscription(): McpSubscription | undefined {
        return this._autoOpenedSubscription;
    }

    /**
     * Transport-level demux for `subscriptions/listen` notifications, before
     * any decoding/era-gating/handler dispatch. Consumes the leading
     * `notifications/subscriptions/acknowledged` referencing a live
     * subscription id (resolves the ack waiter) and an inbound
     * `notifications/cancelled` referencing a live string-typed subscription
     * id (server-side teardown on stdio). Change notifications carrying a
     * subscription id pass through to the existing registered handlers via
     * `super`. An unmatched ack/cancelled is NOT consumed: it reaches
     * `setNotificationHandler` / `fallbackNotificationHandler` instead of
     * being silently swallowed.
     */
    protected override _onnotification(raw: JSONRPCNotification, extra?: MessageExtraInfo): void {
        // A frame of a live `openStream` request goes to that stream only, never to the global handlers.
        const streamId = (raw.params as { _meta?: Record<string, unknown> } | undefined)?._meta?.[SUBSCRIPTION_ID_META_KEY];
        const stream = typeof streamId === 'string' ? this._streamState.get(streamId) : undefined;
        if (stream !== undefined) {
            stream.onNotification(raw);
            return;
        }
        // A frame of an `openStream` request that has ended is dropped; an id this Client never issued is not.
        if (typeof streamId === 'string' && /^stream:\d+$/.test(streamId) && Number(streamId.slice(7)) < this._nextStreamId) return;
        // Response-cache invalidation: a `list_changed` notification means the
        // matching cached list result is stale. Evict (do NOT refetch) before
        // dispatch so a handler that reaches the cache observes the cleared
        // entry. Runs regardless of whether the user
        // configured `listChanged` — derived views (the tool index, output
        // validators) must drop the stale entry either way. `raw.method` is
        // server-controlled; guard with `Object.hasOwn` so an inherited
        // `Object.prototype` member name (`constructor`, `toString`, …) does
        // not reach the iteration as a non-iterable function.
        const evicted = Object.hasOwn(LIST_CHANGED_EVICTIONS, raw.method) ? LIST_CHANGED_EVICTIONS[raw.method] : undefined;
        if (raw.method === 'notifications/resources/updated') {
            // Per-URI eviction (mcp.d's `invalidateLogical`): the now-cached
            // `resources/read` body for this URI is stale on receipt; drop it
            // from BOTH partitions so the next `readResource` for the same URI
            // refetches even within TTL (the documented subscribe → updated →
            // re-read flow). Fire-and-forget like the `list_changed` path —
            // dispatch must not block on an async store.
            const uri = (raw.params as { uri?: unknown } | undefined)?.uri;
            if (typeof uri === 'string') void this._cache.evictKey('resources/read', uri);
        } else if (evicted !== undefined) {
            for (const method of evicted) {
                // `evict()` bumps the generation FIRST and unconditionally
                // (the `ClientResponseCache.write` race guard relies on the
                // bump, not on the store's deletes completing), then drops only THIS
                // server's two partition singletons — co-tenants on a shared
                // store keep their entries. Store failures are reported via
                // `onerror` inside `evict()` and the call resolves, so
                // dispatch (and the user's `listChanged` handler) runs
                // regardless. Fire-and-forget — dispatch must not block on
                // an async store.
                void this._cache.evict(method);
            }
        }
        if (raw.method === 'notifications/subscriptions/acknowledged') {
            const params = raw.params as { _meta?: Record<string, unknown>; notifications?: unknown } | undefined;
            const subscriptionId = params?._meta?.[SUBSCRIPTION_ID_META_KEY];
            const entry = typeof subscriptionId === 'string' ? this._listenState.get(subscriptionId) : undefined;
            if (entry !== undefined) {
                // Route through the era codec (the ack is 2026-only
                // vocabulary): a malformed honored filter still settles the
                // listen — `{}` means "nothing honored".
                const honored = this._wireCodec().validateNotification('notifications/subscriptions/acknowledged', raw);
                entry.settle({ ack: honored.ok ? honored.value.params.notifications : {} });
                return;
            }
        }
        if (raw.method === 'notifications/cancelled') {
            const cancelledId = (raw.params as { requestId?: unknown } | undefined)?.requestId;
            const entry = typeof cancelledId === 'string' ? this._listenState.get(cancelledId) : undefined;
            if (entry !== undefined) {
                // Handles BOTH the pre-ack and post-ack server-side cancel:
                // while opening, settle rejects the pending listen() promise;
                // once open, settle transitions to closed and `closed` resolves
                // 'remote' so the consumer can observe the server-initiated
                // close.
                entry.settle({ cause: 'remote', error: new Error('subscriptions/listen: server cancelled the subscription') });
                return;
            }
        }
        super._onnotification(raw, extra);
    }

    /**
     * Transport-level demux for `subscriptions/listen` responses. A JSON-RPC
     * ERROR for the listen id is the server's pre-ack capacity/params
     * rejection; a JSON-RPC RESULT for the listen id is the spec's
     * `SubscriptionsListenResult` — the server's GRACEFUL-close signal (sent
     * on shutdown). A string-id response that matches a live `_listenState`
     * entry is consumed here (Protocol's `_responseHandlers` map is keyed by
     * NUMBER and never holds a listen id, so passing a string-id response
     * through would surface as "unknown message ID" via `onerror`).
     */
    protected override _onresponse(response: JSONRPCResponse): void {
        const id = response.id;
        // A response to a live `openStream` request ends it: a result gracefully, an error response remotely.
        const stream = typeof id === 'string' ? this._streamState.get(id) : undefined;
        if (stream !== undefined) {
            stream.end(
                isJSONRPCErrorResponse(response)
                    ? { cause: 'remote', error: ProtocolError.fromError(response.error.code, response.error.message, response.error.data) }
                    : { cause: 'graceful', result: response.result }
            );
            return;
        }
        const entry = typeof id === 'string' ? this._listenState.get(id) : undefined;
        if (entry !== undefined) {
            if (isJSONRPCErrorResponse(response)) {
                entry.settle({
                    cause: 'remote',
                    error: ProtocolError.fromError(response.error.code, response.error.message, response.error.data)
                });
            } else {
                // The empty `SubscriptionsListenResult` — the server ended
                // the subscription deliberately. Handles both pre-ack and
                // post-ack: while opening, settle rejects the pending listen()
                // promise with a ConnectionClosed (a server that answers
                // before the ack is shutting down before serving); once open,
                // settle transitions to closed and `closed` resolves
                // 'graceful'. Per Q8, the result body itself is not validated
                // — receipt for the listen id IS the signal (foreign servers
                // may omit `_meta`).
                entry.settle({
                    cause: 'graceful',
                    error: new SdkError(
                        SdkErrorCode.ConnectionClosed,
                        'subscriptions/listen: server closed the subscription gracefully before acknowledging'
                    )
                });
            }
            return;
        }
        super._onresponse(response);
    }

    /**
     * Settle every live per-listen state machine on a transport-initiated
     * close (the server dropping the connection on stdio/InMemory) before
     * Protocol's `_onclose` tears the transport down. The base
     * `_responseHandlers` settlement does not reach `_listenState` (listen
     * ids are never registered there), so without this override a remote
     * close would leave an in-flight `listen()` / open `McpSubscription`
     * hanging.
     */
    protected override _onclose(): void {
        try {
            if (this._listenState.size > 0) {
                const reason = new SdkError(SdkErrorCode.ConnectionClosed, 'Connection closed');
                for (const entry of this._listenState.values()) {
                    entry.settle({ cause: 'remote', error: reason });
                }
                this._listenState.clear();
            }
            this._endStreams();
            this._runCloseListeners();
        } finally {
            // Base teardown runs even if a callback above throws, so pending requests and timers are always settled.
            super._onclose();
        }
    }

    /**
     * Calls a tool on the connected server and returns the result. Automatically validates structured output
     * if the tool has an `outputSchema`.
     *
     * Tool results have two error surfaces: `result.isError` for tool-level failures (the tool ran but reported
     * a problem), and thrown {@linkcode ProtocolError} for protocol-level failures or {@linkcode SdkError} for
     * SDK-level issues (timeouts, missing capabilities).
     *
     * @example Basic usage
     * ```ts source="./client.examples.ts#Client_callTool_basic"
     * const result = await client.callTool({
     *     name: 'calculate-bmi',
     *     arguments: { weightKg: 70, heightM: 1.75 }
     * });
     *
     * // Tool-level errors are returned in the result, not thrown
     * if (result.isError) {
     *     console.error('Tool error:', result.content);
     *     return;
     * }
     *
     * console.log(result.content);
     * ```
     *
     * @example Structured output
     * ```ts source="./client.examples.ts#Client_callTool_structuredOutput"
     * const result = await client.callTool({
     *     name: 'calculate-bmi',
     *     arguments: { weightKg: 70, heightM: 1.75 }
     * });
     *
     * // Machine-readable output for the client application. SEP-2106: structuredContent is
     * // `unknown` (any JSON value). Check for presence with `!== undefined` and narrow before use.
     * if (result.structuredContent !== undefined) {
     *     const sc: unknown = result.structuredContent; // e.g. { bmi: 22.86 }
     *     if (typeof sc === 'object' && sc !== null && 'bmi' in sc) {
     *         console.log(sc.bmi);
     *     }
     * }
     * ```
     */
    async callTool(params: CallToolRequest['params'], options?: CallToolRequestOptions): Promise<CallToolResult> {
        const { result, validateOutput } = await this._callToolSteps(params, options, sendOptions =>
            this.request({ method: 'tools/call', params }, sendOptions)
        );
        validateOutput(result);
        return result;
    }

    /**
     * What `callTool` does around its one `tools/call` send: `Mcp-Param-*`
     * header mirroring, the one-refresh retry on `HEADER_MISMATCH`, and the
     * tool's output validator, returned for the caller to apply to the
     * result that is the tool's output.
     */
    private async _callToolSteps<R>(
        params: CallToolRequest['params'],
        options: CallToolRequestOptions | undefined,
        send: (options: CallToolRequestOptions | undefined) => Promise<R>
    ): Promise<{ result: R; validateOutput: (result: CallToolResult) => void }> {
        // SEP-2243 `Mcp-Param-*` mirroring (protocol revision 2026-07-28; the
        // 5-step client algorithm, steps 3–5). Modern-era only — the legacy
        // `callTool` path is byte-untouched. Transports that share a single
        // channel (stdio, in-memory) ignore the per-request `headers` option,
        // so the spec's stdio MAY-ignore exemption holds without an explicit
        // branch. In a browser environment, dynamically named `Mcp-Param-*`
        // headers cannot be statically allow-listed for credentialed CORS
        // (`Access-Control-Allow-Headers` admits no wildcard with
        // credentials), so mirroring is skipped. NOTE: a conforming SEP-2243
        // server (including this SDK's own `createMcpHandler`) rejects a
        // `tools/call` whose body carries a non-null value for an
        // `x-mcp-header`-declared parameter when the matching `Mcp-Param-*`
        // header is absent — so a browser client of this SDK cannot
        // successfully call such a tool with that argument present unless the
        // server relaxes the missing-header check. This is a known limitation
        // of running SEP-2243 from a browser; pass `null` for the designated
        // argument or supply `options.toolDefinition` against a relaxed server.
        const environment = detectProbeEnvironment();
        const mirroringActive = () => this.getProtocolEra() === 'modern' && environment !== 'browser';
        // Mirroring (and output-schema validation below) read the cached
        // `tools/list` entry directly via `_cache.toolDefinition` /
        // `_cache.outputValidator`. `callTool` never issues a `tools/list`
        // itself — the cache is populated by the caller's own
        // {@linkcode listTools | listTools()} (which now auto-aggregates) and
        // by the `HEADER_MISMATCH` recovery path below. A cold cache means
        // the call proceeds without `Mcp-Param-*` headers (the spec's
        // "client SHOULD send without custom headers" guidance) and without
        // output-schema validation (the v1.x opportunistic behaviour, kept so
        // a legacy/stdio `callTool` still issues zero extra requests).
        const buildSendOptions = async (): Promise<MirroredRequestOptions | undefined> => {
            if (!mirroringActive()) return options;
            // A custom store's `get()` may reject (the documented store
            // contract); route that to `onerror` and degrade to sending
            // without `Mcp-Param-*` headers — same posture as a cold cache —
            // rather than aborting the call before it reaches the wire.
            let scan: XMcpHeaderScanResult | undefined;
            try {
                scan = await this._resolveXMcpHeaderScan(params.name, options?.toolDefinition);
            } catch (error) {
                this._reportStoreError(error);
            }
            if (!scan?.valid || scan.declarations.length === 0) return options;
            const { declarations } = scan;
            const paramHeaders = (sent?: Record<string, unknown>) =>
                buildMcpParamHeaders(declarations, sent?.arguments as typeof params.arguments);
            const headers = { ...options?.headers, ...paramHeaders(params) };
            return { ...options, ...(Object.keys(headers).length > 0 && { headers }), [PARAM_HEADERS]: paramHeaders };
        };

        // SEP-2106: resolve the output validator BEFORE the request so a tool whose outputSchema
        // fails to compile (unsupported `$schema` dialect / invalid pattern / unresolvable `$ref` /
        // any engine error) is surfaced here, per-tool, without a wasted network round-trip and
        // server-side handler execution. When the caller supplied `toolDefinition`, that definition
        // is the source for BOTH the `Mcp-Param-*` mirroring above AND output validation — the two
        // derived views must agree — and is compiled in isolation (never written to the cache). The
        // cache read is guarded: a custom store whose `get()` rejects routes to `onerror` and
        // degrades to skipping validation (same outcome as a cold cache).
        let compiled =
            options?.toolDefinition === undefined
                ? await this._cache
                      .outputValidator(params.name, tool => this._compileOutputValidator(tool))
                      .catch(error => void this._reportStoreError(error))
                : this._compileOutputValidator(options.toolDefinition);
        const assertCompiled = (): void => {
            if (compiled === undefined || compiled.ok) return;
            const err = compiled.compileError;
            const message = (err instanceof Error ? err.message : String(err)).slice(0, 200);
            throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Tool '${params.name}' has an invalid outputSchema: ${message}`);
        };
        assertCompiled();

        // The method-keyed request() path validates the era registry's plain
        // CallToolResult schema — with the result map aligned to the typed
        // map there is no wider union to narrow away.
        let result: R;
        try {
            result = await send(await buildSendOptions());
        } catch (error) {
            // SEP-2243 one-refresh-on-miss: a `HEADER_MISMATCH` rejection on a
            // modern connection means the server enforced an `Mcp-Param-*`
            // header we did not (or could not) send — the cached `tools/list`
            // entry is stale (or cold). Evict it, repopulate via
            // {@linkcode listTools | listTools()} (which auto-aggregates and
            // writes the cache), and retry once with the now-known schema.
            // Never on the legacy era; never when the caller supplied
            // `toolDefinition` (their schema is authoritative).
            const isHeaderMismatch = error instanceof ProtocolError && error.code === HEADER_MISMATCH_ERROR_CODE;
            if (!mirroringActive() || !isHeaderMismatch || options?.toolDefinition !== undefined) {
                throw error;
            }
            // `cacheMode: 'refresh'` so the recovery refetch always reaches
            // the wire — `evict()` reports a custom store's `delete()`
            // failure via `onerror` and resolves, but a no-op/failing
            // `delete()` leaves the stale entry in place; without `'refresh'`
            // the `listTools()` below would cache-serve the very entry whose
            // staleness triggered this recovery. The generation bump still
            // happens regardless, so the refetch's write overwrites.
            const refreshOptions = { signal: options?.signal, timeout: options?.timeout, cacheMode: 'refresh' as const };
            await this._cache.evict('tools/list');
            // The recovery refetch may itself fail (e.g. `listMaxPages`, a
            // transient error that hits only the `tools/list` walk). Surface
            // it via `onerror` so the real cause is observable, then proceed
            // to the retry. NOTE: when the refetch fails the cache stays
            // empty and the retry goes out without `Mcp-Param-*` headers, so
            // a conforming server will likely answer a second
            // `HEADER_MISMATCH` — the refetch failure is observable only
            // through `onerror`.
            await this.listTools(undefined, refreshOptions).catch(error_ => this._reportStoreError(error_));
            // Re-resolve the output validator against the freshly-fetched entry — the pre-flight
            // `compiled` was resolved from the now-evicted cache and may be stale (different
            // outputSchema) or absent (cold cache on the first attempt). The recovery path is only
            // entered when `options.toolDefinition` is undefined, so the cache is the sole source.
            // Re-run the same fail-fast compile-error check before issuing the retry.
            compiled = await this._cache
                .outputValidator(params.name, tool => this._compileOutputValidator(tool))
                .catch(error_ => void this._reportStoreError(error_));
            assertCompiled();
            result = await send(await buildSendOptions());
        }

        const validator = compiled !== undefined && compiled.ok ? compiled.validator : undefined;
        // Bound, not a closure: a task keeps this check, which must not keep the call's arguments alive.
        return { result, validateOutput: this._assertToolOutput.bind(this, params.name, validator) };
    }

    /** Throws when `result` does not satisfy the tool's output schema; `validator` is `undefined` for a tool without one. */
    private _assertToolOutput(toolName: string, validator: JsonSchemaValidator<unknown> | undefined, result: CallToolResult): void {
        // An input_required result is not the tool's output yet; validate the completed retry instead.
        if (validator && !isInputRequiredResult(result)) {
            // If tool has outputSchema, it MUST return structuredContent (unless it's an error).
            // SEP-2106: presence is `=== undefined`, not falsy — `null`/`0`/`false`/`""` are legal
            // values and are validated below (so a falsy value against an object-typed schema still
            // fails; this is not a guard weakening).
            if (result.structuredContent === undefined && !result.isError) {
                throw new ProtocolError(
                    ProtocolErrorCode.InvalidRequest,
                    `Tool ${toolName} has an output schema but did not return structured content`
                );
            }

            // Only validate structured content if present (not when there's an error)
            if (result.structuredContent !== undefined && !result.isError) {
                try {
                    // Validate the structured content against the schema
                    const validationResult = validator(result.structuredContent);

                    if (!validationResult.valid) {
                        throw new ProtocolError(
                            ProtocolErrorCode.InvalidParams,
                            `Structured content does not match the tool's output schema: ${validationResult.errorMessage}`
                        );
                    }
                } catch (error) {
                    if (error instanceof ProtocolError) {
                        throw error;
                    }
                    throw new ProtocolError(
                        ProtocolErrorCode.InvalidParams,
                        `Failed to validate structured content: ${error instanceof Error ? error.message : String(error)}`
                    );
                }
            }
        }
    }

    /**
     * Lists available tools.
     *
     * Called without a `cursor` (the common case), this walks every page and
     * returns the complete aggregated list with no `nextCursor`; the
     * aggregate is also written to the {@linkcode ResponseCacheStore} (the
     * source for {@linkcode callTool | callTool()}'s output-schema validation
     * and SEP-2243 `Mcp-Param-*` header mirroring). Pass an explicit
     * `{ cursor }` to fetch a single page and walk pagination yourself — the
     * per-page path returns the server's raw page (with `nextCursor` for the
     * next call) and does not write the response cache. The auto-aggregate
     * path is capped by {@linkcode ClientOptions | ClientOptions.listMaxPages} (default 64);
     * the per-page path is not.
     *
     * Returns an empty list if the server does not advertise tools capability
     * (or throws if {@linkcode ClientOptions.enforceStrictCapabilities} is enabled).
     *
     * @example
     * ```ts source="./client.examples.ts#Client_listTools_pagination"
     * // No cursor → all pages aggregated for you.
     * const { tools } = await client.listTools();
     * console.log(
     *     'Available tools:',
     *     tools.map(t => t.name)
     * );
     * ```
     */
    async listTools(params?: ListToolsRequest['params'], options?: CacheableRequestOptions): Promise<ListToolsResult> {
        if (!this._serverCapabilities?.tools && !this._enforceStrictCapabilities) {
            // Respect capability negotiation: server does not support tools
            instanceLogger(this).debug?.('Client.listTools() called but server does not advertise tools capability - returning empty list');
            return { tools: [] };
        }
        if (params?.cursor !== undefined) {
            // Per-page: single request, never written to the response cache.
            // SEP-2243: the spec's MUST has no carve-out for paginated reads,
            // so the per-page result is filtered (on a non-stdio modern
            // connection) before returning — the suppressed tool is never
            // observable.
            const page = await this.request({ method: 'tools/list', params }, options);
            this._excludeInvalidXMcpHeaderTools(page);
            return page;
        }
        const hit = await this._serveFromCache<ListToolsResult>('tools/list', undefined, options);
        if (hit !== undefined) return hit;
        // Auto-aggregate: SEP-2243 invalid-`x-mcp-header` exclusion runs on
        // the complete aggregate via the `finalize` hook before the cache
        // write, so the cached entry never holds an unmirrorable tool.
        return this._listAllPages<ListToolsResult>(
            'tools/list',
            params,
            options,
            r => r.tools,
            acc => this._excludeInvalidXMcpHeaderTools(acc)
        );
    }

    /**
     * SEP-2243 (protocol revision 2026-07-28): a Streamable HTTP client MUST
     * exclude tool definitions whose `x-mcp-header` declarations violate the
     * constraints, and SHOULD log a warning naming the tool and the reason.
     * Applied to the CACHED aggregated `tools/list` result (so the entry
     * mirroring reads never holds an unmirrorable tool) AND to every public
     * per-page {@linkcode listTools | listTools()} return (the spec's MUST
     * has no carve-out for paginated reads). The gate is era-only on
     * non-stdio transports — `detectProbeTransportKind` cannot distinguish a
     * real HTTP transport from in-memory/custom transports (it only
     * positively recognizes stdio), and over-excluding on a non-HTTP modern
     * connection is harmless: those transports never carry per-request
     * headers, so an excluded tool would have been uncallable on a Streamable
     * HTTP arm of the same server. Mutates `result.tools` in place.
     */
    private _excludeInvalidXMcpHeaderTools(result: ListToolsResult): void {
        if (this.getProtocolEra() !== 'modern' || !this.transport || detectProbeTransportKind(this.transport) === 'stdio') return;
        const filtered = result.tools.filter(tool => {
            const scan = scanXMcpHeaderDeclarations(tool.inputSchema);
            if (!scan.valid) {
                instanceLogger(this).warn?.(
                    `[mcp-sdk] excluding tool '${tool.name}' from tools/list: invalid x-mcp-header declaration — ${scan.reason}`
                );
                return false;
            }
            return true;
        });
        if (filtered.length !== result.tools.length) result.tools = filtered;
    }

    /**
     * Set up a single list changed handler.
     * @internal
     */
    private _setupListChangedHandler<T>(
        listType: string,
        notificationMethod: NotificationMethod,
        options: ListChangedOptions<T>,
        fetcher: () => Promise<T[]>
    ): void {
        // Validate options using Zod schema (validates autoRefresh and debounceMs)
        const parseResult = parseSchema(ListChangedOptionsBaseSchema, options);
        if (!parseResult.success) {
            throw new Error(`Invalid ${listType} listChanged options: ${parseResult.error.message}`);
        }

        // Validate callback
        if (typeof options.onChanged !== 'function') {
            throw new TypeError(`Invalid ${listType} listChanged options: onChanged must be a function`);
        }

        const { autoRefresh, debounceMs } = parseResult.data;
        const { onChanged } = options;

        const refresh = async () => {
            if (!autoRefresh) {
                onChanged(null, null);
                return;
            }

            try {
                const items = await fetcher();
                onChanged(null, items);
            } catch (error) {
                const newError = error instanceof Error ? error : new Error(String(error));
                onChanged(newError, null);
            }
        };

        const handler = () => {
            if (debounceMs) {
                // Clear any pending debounce timer for this list type
                const existingTimer = this._listChangedDebounceTimers.get(listType);
                if (existingTimer) {
                    clearTimeout(existingTimer);
                }

                // Set up debounced refresh
                const timer = setTimeout(refresh, debounceMs);
                this._listChangedDebounceTimers.set(listType, timer);
            } else {
                // No debounce, refresh immediately
                refresh();
            }
        };

        // Register notification handler
        this.setNotificationHandler(notificationMethod, handler);
    }

    /**
     * Notifies the server that the client's root list has changed. Requires the `roots.listChanged` capability.
     *
     * @deprecated Deprecated as of protocol version 2026-07-28 (SEP-2577).
     * Remains functional during the deprecation window (at least twelve months).
     * Migrate to passing paths via tool parameters, resource URIs, or configuration.
     */
    async sendRootsListChanged() {
        return this.notification({ method: 'notifications/roots/list_changed' });
    }
}
