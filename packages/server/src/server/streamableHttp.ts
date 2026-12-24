/**
 * Web Standards Streamable HTTP Server Transport
 *
 * This is the core transport implementation using Web Standard APIs (`Request`, `Response`, `ReadableStream`).
 * It can run on any runtime that supports Web Standards: Node.js 18+, Cloudflare Workers, Deno, Bun, etc.
 *
 * For Node.js Express/HTTP compatibility, use {@linkcode @modelcontextprotocol/node!NodeStreamableHTTPServerTransport | NodeStreamableHTTPServerTransport} which wraps this transport.
 */

import type { AuthInfo, JSONRPCMessage, JSONRPCRequest, MessageExtraInfo, RequestId, Transport } from '@modelcontextprotocol/core-internal';
import {
    DEFAULT_NEGOTIATED_PROTOCOL_VERSION,
    isInitializeRequest,
    isJsonContentType,
    isJSONRPCErrorResponse,
    isJSONRPCRequest,
    isJSONRPCResultResponse,
    JSONRPCMessageSchema,
    SUPPORTED_PROTOCOL_VERSIONS
} from '@modelcontextprotocol/core-internal';

import { MAX_BATCH_SIZE, readRequestBody, requestBodyTooLargeMessage, resolveMaxRequestBodySize } from './requestBody';
import type { ScopeChallengeHandler } from './scopeChallenge';
import { createScopeChallengeResponse, findScopeChallenge, scopeChallengeResourceMetadataUrl } from './scopeChallenge';
import type { SessionEventStore } from './sessionEventStore';
import { sessionEventStore, STANDALONE_STREAM_ID } from './sessionEventStore';
import { armSseKeepAlive, DEFAULT_SSE_KEEP_ALIVE_MS } from './sseKeepAlive';

export type StreamId = string;
export type EventId = string;

/**
 * Interface for resumability support via event storage
 */
export interface EventStore {
    /**
     * Stores an event for later retrieval
     * @param streamId ID of the stream the event belongs to
     * @param message The JSON-RPC message to store
     * @returns The generated event ID for the stored event
     */
    storeEvent(streamId: StreamId, message: JSONRPCMessage): Promise<EventId>;

    /**
     * Get the stream ID associated with a given event ID.
     * @param eventId The event ID to look up
     * @returns The stream ID, or `undefined` if not found
     *
     * Optional: If not provided, the SDK will use the `streamId` returned by
     * {@linkcode replayEventsAfter} for stream mapping.
     */
    getStreamIdForEventId?(eventId: EventId): Promise<StreamId | undefined>;

    replayEventsAfter(
        lastEventId: EventId,
        {
            send
        }: {
            send: (eventId: EventId, message: JSONRPCMessage) => Promise<void>;
        }
    ): Promise<StreamId>;
}

/**
 * Internal stream mapping for managing SSE connections
 */
interface StreamMapping {
    /** Stream controller for pushing SSE data - only used with `ReadableStream` approach */
    controller?: ReadableStreamDefaultController<Uint8Array>;
    /** Text encoder for SSE formatting */
    encoder?: InstanceType<typeof TextEncoder>;
    /** Promise resolver for JSON response mode */
    resolveJson?: (response: Response) => void;
    /**
     * Event ids already written to this stream by `replayEventsAfter` — lets
     * `send()` skip a duplicate write when the resumed stream registered
     * during the `storeEvent()` await and replay already delivered the event.
     */
    replayedEventIds?: Set<string>;
    /** Cleanup function to close stream and remove mapping */
    cleanup: () => void;
}

/**
 * Configuration options for {@linkcode WebStandardStreamableHTTPServerTransport}
 */
export interface WebStandardStreamableHTTPServerTransportOptions {
    /**
     * Function that generates a session ID for the transport.
     * The session ID SHOULD be globally unique and cryptographically secure (e.g., a securely generated UUID, a JWT, or a cryptographic hash)
     *
     * If not provided, session management is disabled (stateless mode).
     */
    sessionIdGenerator?: (() => string) | undefined;

    /**
     * A callback for session initialization events
     * This is called when the server initializes a new session.
     * Useful in cases when you need to register multiple mcp sessions
     * and need to keep track of them.
     * @param sessionId The generated session ID
     */
    onsessioninitialized?: ((sessionId: string) => void | Promise<void>) | undefined;

    /**
     * A callback for session close events
     * This is called when the server closes a session due to a `DELETE` request.
     * Useful in cases when you need to clean up resources associated with the session.
     * Note that this is different from the transport closing, if you are handling
     * HTTP requests from multiple nodes you might want to close each
     * {@linkcode WebStandardStreamableHTTPServerTransport} after a request is completed while still keeping the
     * session open/running.
     * @param sessionId The session ID that was closed
     */
    onsessionclosed?: ((sessionId: string) => void | Promise<void>) | undefined;

    /**
     * If `true`, the server will return JSON responses instead of starting an SSE stream.
     * This can be useful for simple request/response scenarios without streaming.
     * Default is `false` (SSE streams are preferred).
     */
    enableJsonResponse?: boolean;

    /**
     * Event store for resumability support
     * If provided, resumability will be enabled, allowing clients to reconnect and resume messages
     */
    eventStore?: EventStore;

    /**
     * List of allowed `Host` header values for DNS rebinding protection.
     * If not specified, host validation is disabled.
     * @deprecated Use external middleware for host validation instead.
     */
    allowedHosts?: string[];

    /**
     * List of allowed `Origin` header values for DNS rebinding protection.
     * If not specified, origin validation is disabled.
     * @deprecated Use external middleware for origin validation instead.
     */
    allowedOrigins?: string[];

    /**
     * Enable DNS rebinding protection (requires `allowedHosts` and/or `allowedOrigins` to be configured).
     * Default is `false` for backwards compatibility.
     * @deprecated Use external middleware for DNS rebinding protection instead.
     */
    enableDnsRebindingProtection?: boolean;

    /**
     * Retry interval in milliseconds to suggest to clients in SSE `retry` field.
     * When set, the server will send a `retry` field in SSE priming events to control
     * client reconnection timing for polling behavior.
     */
    retryInterval?: number;

    /**
     * Interval in milliseconds between SSE keep-alive comment frames.
     * Defaults to `15000`; set to `0` to disable.
     */
    keepAliveMs?: number;

    /**
     * Upper bound, in bytes, on a POST body the transport reads itself. A body
     * over the bound (declared `Content-Length`, or observed while streaming)
     * is answered `413` before anything is parsed. Not applied when the caller
     * supplies `parsedBody`. Must be a positive number.
     * @default 4194304 (4 MiB)
     */
    maxRequestBodySize?: number;

    /**
     * List of protocol versions that this transport will accept.
     * Used to validate the `mcp-protocol-version` header in incoming requests.
     *
     * Note: When using {@linkcode server/server.Server.connect | Server.connect()}, the server automatically passes its
     * `supportedProtocolVersions` to the transport, so you typically don't need
     * to set this option directly.
     *
     * @default {@linkcode SUPPORTED_PROTOCOL_VERSIONS}
     */
    supportedProtocolVersions?: string[];
}

/**
 * Options for handling a request
 */
export interface HandleRequestOptions {
    /**
     * Pre-parsed request body. If provided, the transport will use this instead of reading and parsing the request body.
     * Useful when using body-parser middleware that has already parsed the body.
     */
    parsedBody?: unknown;

    /**
     * Authentication info from middleware. If provided, will be passed to message handlers.
     */
    authInfo?: AuthInfo;
}

/**
 * Server transport for Web Standards Streamable HTTP: this implements the MCP Streamable HTTP transport specification
 * using Web Standard APIs (`Request`, `Response`, `ReadableStream`).
 *
 * This transport works on any runtime that supports Web Standards: Node.js 18+, Cloudflare Workers, Deno, Bun, etc.
 *
 * In stateful mode:
 * - Session ID is generated and included in response headers
 * - Session ID is always included in initialization responses
 * - Requests with invalid session IDs are rejected with `404 Not Found`
 * - Non-initialization requests without a session ID are rejected with `400 Bad Request`
 * - State is maintained in-memory (connections, message history)
 *
 * In stateless mode:
 * - No Session ID is included in any responses
 * - No session validation is performed
 *
 * @example Stateful setup
 * ```ts source="./streamableHttp.examples.ts#WebStandardStreamableHTTPServerTransport_stateful"
 * const server = new McpServer({ name: 'my-server', version: '1.0.0' });
 *
 * const transport = new WebStandardStreamableHTTPServerTransport({
 *     sessionIdGenerator: () => crypto.randomUUID()
 * });
 *
 * await server.connect(transport);
 * ```
 *
 * @example Stateless setup
 * ```ts source="./streamableHttp.examples.ts#WebStandardStreamableHTTPServerTransport_stateless"
 * const transport = new WebStandardStreamableHTTPServerTransport({
 *     sessionIdGenerator: undefined
 * });
 * ```
 *
 * @example Hono.js
 * ```ts source="./streamableHttp.examples.ts#WebStandardStreamableHTTPServerTransport_hono"
 * app.all('/mcp', async c => {
 *     // Stateless example: create a server and a transport per request.
 *     const server = new McpServer({ name: 'my-server', version: '1.0.0' });
 *     const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
 *     await server.connect(transport);
 *     return transport.handleRequest(c.req.raw);
 * });
 * ```
 *
 * @example Cloudflare Workers
 * ```ts source="./streamableHttp.examples.ts#WebStandardStreamableHTTPServerTransport_workers"
 * const worker = {
 *     async fetch(request: Request): Promise<Response> {
 *         // Stateless example: create a server and a transport per request.
 *         const server = new McpServer({ name: 'my-server', version: '1.0.0' });
 *         const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
 *         await server.connect(transport);
 *         return transport.handleRequest(request);
 *     }
 * };
 * ```
 */
export class WebStandardStreamableHTTPServerTransport implements Transport {
    // when sessionId is not set (undefined), it means the transport is in stateless mode
    private sessionIdGenerator: (() => string) | undefined;
    private _started: boolean = false;
    private _hasHandledRequest: boolean = false;
    private _closed: boolean = false;
    private _streamMapping: Map<string, StreamMapping> = new Map();
    private _requestToStreamMapping: Map<RequestId, string> = new Map();
    private _requestResponseMap: Map<RequestId, JSONRPCMessage> = new Map();
    private _initialized: boolean = false;
    private _enableJsonResponse: boolean = false;
    private _standaloneSseStreamId: string = STANDALONE_STREAM_ID;
    private _eventStore?: SessionEventStore;
    private _onsessioninitialized?: ((sessionId: string) => void | Promise<void>) | undefined;
    private _onsessionclosed?: ((sessionId: string) => void | Promise<void>) | undefined;
    private _allowedHosts?: string[];
    private _allowedOrigins?: string[];
    private _enableDnsRebindingProtection: boolean;
    private _retryInterval?: number;
    private _supportedProtocolVersions: string[];
    private _keepAliveMs: number;
    private _maxRequestBodySize: number;
    private _scopeChallengeResolver?: ScopeChallengeHandler;

    sessionId?: string;
    onclose?: () => void;
    onerror?: (error: Error) => void;
    onmessage?: (message: JSONRPCMessage, extra?: MessageExtraInfo) => void;

    constructor(options: WebStandardStreamableHTTPServerTransportOptions = {}) {
        this.sessionIdGenerator = options.sessionIdGenerator;
        this._enableJsonResponse = options.enableJsonResponse ?? false;
        this._eventStore = options.eventStore ? sessionEventStore(options.eventStore, () => this.sessionId) : undefined;
        this._onsessioninitialized = options.onsessioninitialized;
        this._onsessionclosed = options.onsessionclosed;
        this._allowedHosts = options.allowedHosts;
        this._allowedOrigins = options.allowedOrigins;
        this._enableDnsRebindingProtection = options.enableDnsRebindingProtection ?? false;
        this._retryInterval = options.retryInterval;
        this._supportedProtocolVersions = options.supportedProtocolVersions ?? SUPPORTED_PROTOCOL_VERSIONS;
        this._keepAliveMs = options.keepAliveMs ?? DEFAULT_SSE_KEEP_ALIVE_MS;
        this._maxRequestBodySize = resolveMaxRequestBodySize(options.maxRequestBodySize);
    }

    private startKeepAlive(
        controller: ReadableStreamDefaultController<Uint8Array>,
        encoder: InstanceType<typeof TextEncoder>
    ): ReturnType<typeof setInterval> | undefined {
        if (this._closed) return undefined;

        const timer = armSseKeepAlive(this._keepAliveMs, () => {
            try {
                controller.enqueue(encoder.encode(': keepalive\n\n'));
            } catch {
                if (timer !== undefined) clearInterval(timer);
            }
        });
        return timer;
    }

    /** Sets the scope challenge resolver for parsed JSON-RPC requests. */
    setScopeChallengeResolver(resolver: ScopeChallengeHandler): void {
        this._scopeChallengeResolver = resolver;
    }

    /**
     * Starts the transport. This is required by the {@linkcode Transport} interface but is a no-op
     * for the Streamable HTTP transport as connections are managed per-request.
     */
    async start(): Promise<void> {
        if (this._started) {
            throw new Error('Transport already started');
        }
        this._started = true;
    }

    /**
     * Sets the supported protocol versions for header validation.
     * Called by the server during {@linkcode server/server.Server.connect | connect()} to pass its supported versions.
     */
    setSupportedProtocolVersions(versions: string[]): void {
        this._supportedProtocolVersions = versions;
    }

    /**
     * Helper to create a JSON error response
     */
    private createJsonErrorResponse(
        status: number,
        code: number,
        message: string,
        options?: { headers?: Record<string, string>; data?: string }
    ): Response {
        const error: { code: number; message: string; data?: string } = { code, message };
        if (options?.data !== undefined) {
            error.data = options.data;
        }
        return Response.json(
            {
                jsonrpc: '2.0',
                error,
                id: null
            },
            {
                status,
                headers: {
                    'Content-Type': 'application/json',
                    ...options?.headers
                }
            }
        );
    }

    private async _checkScopeChallenge(messages: JSONRPCMessage[], authInfo?: AuthInfo): Promise<Response | undefined> {
        // Active whenever a connected McpServer supplied a resolver (it
        // resolves per-primitive scopeChallenge callbacks); the challenge's
        // resource_metadata parameter is derived from the verified AuthInfo
        // and omitted when unavailable.
        if (!this._scopeChallengeResolver) {
            return undefined;
        }
        const requests: JSONRPCRequest[] = messages.filter(message => isJSONRPCRequest(message));
        const challenge = await findScopeChallenge(requests, authInfo, this._scopeChallengeResolver);
        return challenge === undefined ? undefined : createScopeChallengeResponse(challenge, scopeChallengeResourceMetadataUrl(authInfo));
    }

    /**
     * Validates request headers for DNS rebinding protection.
     * @returns Error response if validation fails, `undefined` if validation passes.
     */
    private validateRequestHeaders(req: Request): Response | undefined {
        // Skip validation if protection is not enabled
        if (!this._enableDnsRebindingProtection) {
            return undefined;
        }

        // Validate Host header if allowedHosts is configured
        if (this._allowedHosts && this._allowedHosts.length > 0) {
            const hostHeader = req.headers.get('host');
            if (!hostHeader || !this._allowedHosts.includes(hostHeader)) {
                const error = `Invalid Host header: ${hostHeader}`;
                this.onerror?.(new Error(error));
                return this.createJsonErrorResponse(403, -32_000, error);
            }
        }

        // Validate Origin header if allowedOrigins is configured
        if (this._allowedOrigins && this._allowedOrigins.length > 0) {
            const originHeader = req.headers.get('origin');
            if (originHeader && !this._allowedOrigins.includes(originHeader)) {
                const error = `Invalid Origin header: ${originHeader}`;
                this.onerror?.(new Error(error));
                return this.createJsonErrorResponse(403, -32_000, error);
            }
        }

        return undefined;
    }

    /**
     * Handles an incoming HTTP request, whether `GET`, `POST`, or `DELETE`
     * Returns a `Response` object (Web Standard)
     */
    async handleRequest(req: Request, options?: HandleRequestOptions): Promise<Response> {
        if (this._closed) {
            return this.createJsonErrorResponse(404, -32_001, 'Session not found');
        }

        // A stateless transport (no sessionIdGenerator) serves exactly one request.
        if (!this.sessionIdGenerator && this._hasHandledRequest) {
            throw new Error('Stateless transport cannot be reused across requests. Create a new transport per request.');
        }
        this._hasHandledRequest = true;

        // Validate request headers for DNS rebinding protection
        const validationError = this.validateRequestHeaders(req);
        if (validationError) {
            return validationError;
        }

        switch (req.method) {
            case 'POST': {
                return this.handlePostRequest(req, options);
            }
            case 'GET': {
                return this.handleGetRequest(req);
            }
            case 'DELETE': {
                return this.handleDeleteRequest(req);
            }
            default: {
                return this.handleUnsupportedRequest();
            }
        }
    }

    /**
     * Returns true if the client's protocol version supports empty SSE data in
     * priming events (the fix shipped with protocol version `2025-11-25`).
     *
     * The version is checked for membership in this transport instance's
     * supported protocol versions rather than with an open-ended
     * `>= '2025-11-25'` comparison: the value may come from an `initialize`
     * request body, which (unlike the `MCP-Protocol-Version` header) is not
     * validated against `supportedProtocolVersions` before reaching this
     * check. An unknown future version string must not silently enable
     * behavior reserved for versions this transport actually supports.
     */
    private supportsEmptySSEData(protocolVersion: string): boolean {
        return this._supportedProtocolVersions.includes(protocolVersion) && protocolVersion >= '2025-11-25';
    }

    /**
     * Writes a priming event to establish resumption capability.
     * Only sends if `eventStore` is configured (opt-in for resumability) and
     * the client's protocol version supports empty SSE data (a supported
     * version that is >= `2025-11-25`).
     */
    private async writePrimingEvent(
        controller: ReadableStreamDefaultController<Uint8Array>,
        encoder: InstanceType<typeof TextEncoder>,
        streamId: string,
        protocolVersion: string
    ): Promise<void> {
        if (!this._eventStore) {
            return;
        }

        // Priming events have empty data which older clients cannot handle.
        // Only send priming events to clients whose protocol version includes
        // the fix for handling empty SSE data.
        if (!this.supportsEmptySSEData(protocolVersion)) {
            return;
        }

        const primingEventId = await this._eventStore.storeEvent(streamId, {} as JSONRPCMessage);
        if (this._closed) {
            // close() has already closed the controller, so enqueue() would throw.
            return;
        }

        let primingEvent = `id: ${primingEventId}\ndata: \n\n`;
        if (this._retryInterval !== undefined) {
            primingEvent = `id: ${primingEventId}\nretry: ${this._retryInterval}\ndata: \n\n`;
        }
        controller.enqueue(encoder.encode(primingEvent));
    }

    /**
     * Handles `GET` requests for SSE stream
     */
    private async handleGetRequest(req: Request): Promise<Response> {
        // The client MUST include an Accept header, listing text/event-stream as a supported content type.
        const acceptHeader = req.headers.get('accept');
        if (!acceptHeader?.includes('text/event-stream')) {
            this.onerror?.(new Error('Not Acceptable: Client must accept text/event-stream'));
            return this.createJsonErrorResponse(406, -32_000, 'Not Acceptable: Client must accept text/event-stream');
        }

        // If an Mcp-Session-Id is returned by the server during initialization,
        // clients using the Streamable HTTP transport MUST include it
        // in the Mcp-Session-Id header on all of their subsequent HTTP requests.
        const sessionError = this.validateSession(req);
        if (sessionError) {
            return sessionError;
        }
        const protocolError = this.validateProtocolVersion(req);
        if (protocolError) {
            return protocolError;
        }

        // Handle resumability: check for Last-Event-ID header
        if (this._eventStore) {
            const lastEventId = req.headers.get('last-event-id');
            if (lastEventId) {
                return this.replayEvents(lastEventId);
            }
        }

        // Check if there's already an active standalone SSE stream for this session
        if (this._streamMapping.get(this._standaloneSseStreamId) !== undefined) {
            // Only one GET SSE stream is allowed per session
            this.onerror?.(new Error('Conflict: Only one SSE stream is allowed per session'));
            return this.createJsonErrorResponse(409, -32_000, 'Conflict: Only one SSE stream is allowed per session');
        }

        const encoder = new TextEncoder();
        let streamController: ReadableStreamDefaultController<Uint8Array>;
        // Captured by cancel/cleanup before it is assigned after stream setup.
        // eslint-disable-next-line prefer-const
        let keepAliveTimer: ReturnType<typeof setInterval> | undefined;

        // Create a ReadableStream with a controller we can use to push SSE events
        const readable = new ReadableStream<Uint8Array>({
            start: controller => {
                streamController = controller;
            },
            cancel: () => {
                if (keepAliveTimer !== undefined) clearInterval(keepAliveTimer);
                // Stream was cancelled by client. Only drop the mapping when
                // it still points at THIS controller — a stale cancel must not
                // delete a successor stream registered by a later GET/resume.
                if (this._streamMapping.get(this._standaloneSseStreamId)?.controller === streamController) {
                    this._streamMapping.delete(this._standaloneSseStreamId);
                }
            }
        });

        const headers: Record<string, string> = {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no'
        };

        // After initialization, always include the session ID if we have one
        if (this.sessionId !== undefined) {
            headers['mcp-session-id'] = this.sessionId;
        }

        // Store the stream mapping with the controller for pushing data
        this._streamMapping.set(this._standaloneSseStreamId, {
            controller: streamController!,
            encoder,
            cleanup: () => {
                if (keepAliveTimer !== undefined) clearInterval(keepAliveTimer);
                this._streamMapping.delete(this._standaloneSseStreamId);
                try {
                    streamController!.close();
                } catch {
                    // Controller might already be closed
                }
            }
        });

        keepAliveTimer = this.startKeepAlive(streamController!, encoder);
        return new Response(readable, { headers });
    }

    /**
     * Replays events that would have been sent after the specified event ID
     * Only used when resumability is enabled
     */
    private async replayEvents(lastEventId: string): Promise<Response> {
        if (!this._eventStore) {
            this.onerror?.(new Error('Event store not configured'));
            return this.createJsonErrorResponse(400, -32_000, 'Event store not configured');
        }

        try {
            // If getStreamIdForEventId is available, use it for conflict checking
            let streamId: string | undefined;
            if (this._eventStore.getStreamIdForEventId) {
                streamId = await this._eventStore.getStreamIdForEventId(lastEventId);

                if (!streamId) {
                    this.onerror?.(new Error('Invalid event ID format'));
                    return this.createJsonErrorResponse(400, -32_000, 'Invalid event ID format');
                }

                // Check conflict with the SAME streamId we'll use for mapping
                if (this._streamMapping.get(streamId) !== undefined) {
                    this.onerror?.(new Error('Conflict: Stream already has an active connection'));
                    return this.createJsonErrorResponse(409, -32_000, 'Conflict: Stream already has an active connection');
                }
            }

            const headers: Record<string, string> = {
                'Content-Type': 'text/event-stream',
                'Cache-Control': 'no-cache, no-transform',
                Connection: 'keep-alive',
                'X-Accel-Buffering': 'no'
            };

            if (this.sessionId !== undefined) {
                headers['mcp-session-id'] = this.sessionId;
            }

            // Create a ReadableStream with controller for SSE
            const encoder = new TextEncoder();
            let streamController: ReadableStreamDefaultController<Uint8Array>;
            let keepAliveTimer: ReturnType<typeof setInterval> | undefined;
            let cancelled = false;
            // Captured by the cancel closure below before it's assigned (after
            // replayEventsAfter resolves) — must be `let`.
            // eslint-disable-next-line prefer-const
            let replayedStreamId: string | undefined;

            const readable = new ReadableStream<Uint8Array>({
                start: controller => {
                    streamController = controller;
                },
                cancel: () => {
                    cancelled = true;
                    if (keepAliveTimer !== undefined) clearInterval(keepAliveTimer);
                    // Stream was cancelled by client — drop the mapping so a
                    // subsequent reconnect with the same Last-Event-ID is not
                    // refused with 409 by the conflict check above. Only delete
                    // when the mapped entry is still THIS closure's controller:
                    // a stale cancel from an earlier resume must not delete a
                    // successor resumed stream a re-poll has since registered.
                    if (replayedStreamId !== undefined && this._streamMapping.get(replayedStreamId)?.controller === streamController) {
                        this._streamMapping.delete(replayedStreamId);
                    }
                }
            });

            // Replay events - returns the streamId for backwards compatibility
            const replayedEventIds = new Set<string>();
            replayedStreamId = await this._eventStore.replayEventsAfter(lastEventId, {
                send: async (eventId: string, message: JSONRPCMessage) => {
                    replayedEventIds.add(eventId);
                    const success = this.writeSSEEvent(streamController!, encoder, message, eventId);
                    if (!success) {
                        try {
                            streamController!.close();
                        } catch {
                            // Controller might already be closed
                        }
                    }
                }
            });

            if (this._closed || cancelled) {
                try {
                    streamController!.close();
                } catch {
                    // Controller already closed/cancelled.
                }
                return this.createJsonErrorResponse(404, -32_001, 'Session not found');
            }

            if (replayedStreamId === undefined) {
                this.onerror?.(new Error('Unknown stream for event ID'));
                return this.createJsonErrorResponse(400, -32_000, 'Unknown stream for event ID');
            }

            this._streamMapping.get(replayedStreamId)?.cleanup();
            this._streamMapping.set(replayedStreamId, {
                controller: streamController!,
                encoder,
                replayedEventIds,
                cleanup: () => {
                    if (keepAliveTimer !== undefined) clearInterval(keepAliveTimer);
                    this._streamMapping.delete(replayedStreamId!);
                    try {
                        streamController!.close();
                    } catch {
                        // Controller might already be closed
                    }
                }
            });

            // If this is a per-request stream and no in-flight request still
            // targets this streamId, the request was already retired by the
            // clean-return path while disconnected and the replay above just
            // delivered the final response. Per the spec the server SHOULD
            // close the SSE stream after the JSON-RPC response — close and
            // unregister so a later reconnect isn't refused with 409. The
            // standalone GET stream is never request-scoped and stays open.
            if (replayedStreamId !== this._standaloneSseStreamId) {
                const hasInFlightRequest = [...this._requestToStreamMapping.values()].includes(replayedStreamId);
                if (!hasInFlightRequest) {
                    this._streamMapping.delete(replayedStreamId);
                    try {
                        streamController!.close();
                    } catch {
                        // Controller might already be closed
                    }
                }
            }

            if (this._streamMapping.get(replayedStreamId)?.controller === streamController!) {
                keepAliveTimer = this.startKeepAlive(streamController!, encoder);
            }
            return new Response(readable, { headers });
        } catch (error) {
            this.onerror?.(error as Error);
            return this.createJsonErrorResponse(500, -32_000, 'Error replaying events');
        }
    }

    /**
     * Writes an event to an SSE stream via controller with proper formatting
     */
    private writeSSEEvent(
        controller: ReadableStreamDefaultController<Uint8Array>,
        encoder: InstanceType<typeof TextEncoder>,
        message: JSONRPCMessage,
        eventId?: string
    ): boolean {
        try {
            let eventData = `event: message\n`;
            // Include event ID if provided - this is important for resumability
            if (eventId) {
                eventData += `id: ${eventId}\n`;
            }
            eventData += `data: ${JSON.stringify(message)}\n\n`;
            controller.enqueue(encoder.encode(eventData));
            return true;
        } catch (error) {
            this.onerror?.(error as Error);
            return false;
        }
    }

    /**
     * Handles unsupported requests (`PUT`, `PATCH`, etc.)
     */
    private handleUnsupportedRequest(): Response {
        this.onerror?.(new Error('Method not allowed.'));
        return Response.json(
            {
                jsonrpc: '2.0',
                error: {
                    code: -32_000,
                    message: 'Method not allowed.'
                },
                id: null
            },
            {
                status: 405,
                headers: {
                    Allow: 'GET, POST, DELETE',
                    'Content-Type': 'application/json'
                }
            }
        );
    }

    /**
     * Handles `POST` requests containing JSON-RPC messages
     */
    private async handlePostRequest(req: Request, options?: HandleRequestOptions): Promise<Response> {
        try {
            // Validate the Accept header
            const acceptHeader = req.headers.get('accept');
            // The client MUST include an Accept header, listing both application/json and text/event-stream as supported content types.
            // Accept is a comma-separated list, so a substring check is the intended semantics here (unlike Content-Type below).
            // eslint-disable-next-line no-restricted-syntax
            if (!acceptHeader?.includes('application/json') || !acceptHeader.includes('text/event-stream')) {
                this.onerror?.(new Error('Not Acceptable: Client must accept both application/json and text/event-stream'));
                return this.createJsonErrorResponse(
                    406,
                    -32_000,
                    'Not Acceptable: Client must accept both application/json and text/event-stream'
                );
            }

            // Parsed media type, never a substring match — see
            // isJsonContentType. This check stays here for hand-wired
            // transports; via createMcpHandler the entry's own check answers
            // first.
            const ct = req.headers.get('content-type');
            if (!isJsonContentType(ct)) {
                this.onerror?.(new Error('Unsupported Media Type: Content-Type must be application/json'));
                return this.createJsonErrorResponse(415, -32_000, 'Unsupported Media Type: Content-Type must be application/json');
            }

            const request = req;

            let rawMessage;
            if (options?.parsedBody === undefined) {
                try {
                    const body = await readRequestBody(req, this._maxRequestBodySize);
                    if (body.tooLarge) {
                        const message = requestBodyTooLargeMessage(this._maxRequestBodySize);
                        this.onerror?.(new Error(message));
                        return this.createJsonErrorResponse(413, -32_000, message);
                    }
                    rawMessage = JSON.parse(body.text);
                } catch (error) {
                    this.onerror?.(error as Error);
                    return this.createJsonErrorResponse(400, -32_700, 'Parse error: Invalid JSON');
                }
            } else {
                rawMessage = options.parsedBody;
            }
            if (Array.isArray(rawMessage) && rawMessage.length > MAX_BATCH_SIZE) {
                this.onerror?.(new Error(`Invalid Request: Batch must not exceed ${MAX_BATCH_SIZE} messages`));
                return this.createJsonErrorResponse(400, -32_600, `Invalid Request: Batch must not exceed ${MAX_BATCH_SIZE} messages`);
            }

            let messages: JSONRPCMessage[];

            // handle batch and single messages
            try {
                messages = Array.isArray(rawMessage)
                    ? rawMessage.map(msg => JSONRPCMessageSchema.parse(msg))
                    : [JSONRPCMessageSchema.parse(rawMessage)];
            } catch (error) {
                this.onerror?.(error as Error);
                return this.createJsonErrorResponse(400, -32_700, 'Parse error: Invalid JSON-RPC message');
            }

            if (this._closed) {
                return this.createJsonErrorResponse(404, -32_001, 'Session not found');
            }

            // Check if this is an initialization request
            // https://spec.modelcontextprotocol.io/specification/2025-03-26/basic/lifecycle/
            // The schema-validated guard (types/guards.ts → types/schemas.ts —
            // NOT a wire/rev* import) gates a transport state mutation: a
            // malformed `initialize` must NOT set `_initialized = true` before
            // the protocol layer rejects it.
            const isInitializationRequest = messages.some(element => isInitializeRequest(element));
            if (isInitializationRequest) {
                // If it's a server with session management and the session ID is already set we should reject the request
                // to avoid re-initialization.
                if (this._initialized && this.sessionId !== undefined) {
                    this.onerror?.(new Error('Invalid Request: Server already initialized'));
                    return this.createJsonErrorResponse(400, -32_600, 'Invalid Request: Server already initialized');
                }
                if (messages.length > 1) {
                    this.onerror?.(new Error('Invalid Request: Only one initialization request is allowed'));
                    return this.createJsonErrorResponse(400, -32_600, 'Invalid Request: Only one initialization request is allowed');
                }
                this.sessionId = this.sessionIdGenerator?.();
                this._initialized = true;

                // If we have a session ID and an onsessioninitialized handler, call it immediately
                // This is needed in cases where the server needs to keep track of multiple sessions
                if (this.sessionId && this._onsessioninitialized) {
                    await Promise.resolve(this._onsessioninitialized(this.sessionId));
                }
                if (this._eventStore) await this._eventStore.ready();
            }
            if (!isInitializationRequest) {
                // If an Mcp-Session-Id is returned by the server during initialization,
                // clients using the Streamable HTTP transport MUST include it
                // in the Mcp-Session-Id header on all of their subsequent HTTP requests.
                const sessionError = this.validateSession(req);
                if (sessionError) {
                    return sessionError;
                }
                // Mcp-Protocol-Version header is required for all requests after initialization.
                const protocolError = this.validateProtocolVersion(req);
                if (protocolError) {
                    return protocolError;
                }
            }

            if (this._closed) {
                return this.createJsonErrorResponse(404, -32_001, 'Session not found');
            }

            // Check before opening SSE so an insufficient token can receive HTTP 403.
            let scopeChallengeResponse: Response | undefined;
            try {
                scopeChallengeResponse = await this._checkScopeChallenge(messages, options?.authInfo);
            } catch (error) {
                this.onerror?.(error as Error);
                return this.createJsonErrorResponse(500, -32_603, 'Internal server error');
            }
            if (this._closed) {
                return this.createJsonErrorResponse(404, -32_001, 'Session not found');
            }
            if (scopeChallengeResponse) {
                return scopeChallengeResponse;
            }

            // check if it contains requests
            const hasRequests = messages.some(element => isJSONRPCRequest(element));

            if (!hasRequests) {
                // if it only contains notifications or responses, return 202
                for (const message of messages) {
                    this.onmessage?.(message, { authInfo: options?.authInfo, request });
                }
                return new Response(null, { status: 202 });
            }

            // The default behavior is to use SSE streaming
            // but in some cases server will return JSON responses
            const streamId = this._eventStore?.newStreamId() ?? crypto.randomUUID();

            // Extract protocol version for priming event decision.
            // For initialize requests, get from request params.
            // For other requests, get from header (already validated).
            const initRequest = messages.find(m => isInitializeRequest(m));
            const clientProtocolVersion = initRequest
                ? initRequest.params.protocolVersion
                : (req.headers.get('mcp-protocol-version') ?? DEFAULT_NEGOTIATED_PROTOCOL_VERSION);

            if (this._enableJsonResponse) {
                // For JSON response mode, return a Promise that resolves when all responses are ready
                return new Promise<Response>(resolve => {
                    this._streamMapping.set(streamId, {
                        resolveJson: resolve,
                        cleanup: () => {
                            this._streamMapping.delete(streamId);
                        }
                    });

                    for (const message of messages) {
                        if (isJSONRPCRequest(message)) {
                            this._requestToStreamMapping.set(message.id, streamId);
                        }
                    }

                    for (const message of messages) {
                        this.onmessage?.(message, { authInfo: options?.authInfo, request });
                    }
                });
            }

            // SSE streaming mode - use ReadableStream with controller for more reliable data pushing
            const encoder = new TextEncoder();
            let streamController: ReadableStreamDefaultController<Uint8Array>;
            let keepAliveTimer: ReturnType<typeof setInterval> | undefined;

            const readable = new ReadableStream<Uint8Array>({
                start: controller => {
                    streamController = controller;
                },
                cancel: () => {
                    if (keepAliveTimer !== undefined) clearInterval(keepAliveTimer);
                    // Stream was cancelled by client. Only drop the mapping
                    // when it still points at THIS controller — a stale cancel
                    // (firing after a Last-Event-ID reconnect registered a
                    // resumed stream under the same streamId) must not delete
                    // the successor.
                    if (this._streamMapping.get(streamId)?.controller === streamController) {
                        this._streamMapping.delete(streamId);
                    }
                }
            });

            const headers: Record<string, string> = {
                'Content-Type': 'text/event-stream',
                'Cache-Control': 'no-cache, no-transform',
                Connection: 'keep-alive',
                'X-Accel-Buffering': 'no'
            };

            // After initialization, always include the session ID if we have one
            if (this.sessionId !== undefined) {
                headers['mcp-session-id'] = this.sessionId;
            }

            // Store the response for this request to send messages back through this connection
            // We need to track by request ID to maintain the connection
            for (const message of messages) {
                if (isJSONRPCRequest(message)) {
                    this._streamMapping.set(streamId, {
                        controller: streamController!,
                        encoder,
                        cleanup: () => {
                            if (keepAliveTimer !== undefined) clearInterval(keepAliveTimer);
                            this._streamMapping.delete(streamId);
                            try {
                                streamController!.close();
                            } catch {
                                // Controller might already be closed
                            }
                        }
                    });
                    this._requestToStreamMapping.set(message.id, streamId);
                }
            }

            // Write priming event if event store is configured (after mapping is set up)
            await this.writePrimingEvent(streamController!, encoder, streamId, clientProtocolVersion);
            if (this._closed) {
                return this.createJsonErrorResponse(404, -32_001, 'Session not found');
            }

            // handle each message
            for (const message of messages) {
                // Build closeSSEStream callback for requests when eventStore is configured
                // AND client supports resumability (a supported protocol version >= 2025-11-25).
                // Old clients can't resume if the stream is closed early because they
                // didn't receive a priming event with an event ID.
                let closeSSEStream: (() => void) | undefined;
                let closeStandaloneSSEStream: (() => void) | undefined;
                if (isJSONRPCRequest(message) && this._eventStore && this.supportsEmptySSEData(clientProtocolVersion)) {
                    closeSSEStream = () => {
                        this.closeSSEStream(message.id);
                    };
                    closeStandaloneSSEStream = () => {
                        this.closeStandaloneSSEStream();
                    };
                }

                this.onmessage?.(message, { authInfo: options?.authInfo, request, closeSSEStream, closeStandaloneSSEStream });
            }
            // The server SHOULD NOT close the SSE stream before sending all JSON-RPC responses
            // This will be handled by the send() method when responses are ready

            if (this._streamMapping.get(streamId)?.controller === streamController!) {
                keepAliveTimer = this.startKeepAlive(streamController!, encoder);
            }
            return new Response(readable, { status: 200, headers });
        } catch (error) {
            // return JSON-RPC formatted error
            this.onerror?.(error as Error);
            return this.createJsonErrorResponse(400, -32_700, 'Parse error', { data: String(error) });
        }
    }

    /**
     * Handles `DELETE` requests to terminate sessions
     */
    private async handleDeleteRequest(req: Request): Promise<Response> {
        const sessionError = this.validateSession(req);
        if (sessionError) {
            return sessionError;
        }
        const protocolError = this.validateProtocolVersion(req);
        if (protocolError) {
            return protocolError;
        }

        try {
            await Promise.resolve(this._onsessionclosed?.(this.sessionId!));
            return new Response(null, { status: 200 });
        } finally {
            await this.close();
        }
    }

    /**
     * Validates session ID for non-initialization requests.
     * Returns `Response` error if invalid, `undefined` otherwise
     */
    private validateSession(req: Request): Response | undefined {
        if (this.sessionIdGenerator === undefined) {
            // If the sessionIdGenerator ID is not set, the session management is disabled
            // and we don't need to validate the session ID
            return undefined;
        }
        if (!this._initialized) {
            // If the server has not been initialized yet, reject all requests
            this.onerror?.(new Error('Bad Request: Server not initialized'));
            return this.createJsonErrorResponse(400, -32_000, 'Bad Request: Server not initialized');
        }

        const sessionId = req.headers.get('mcp-session-id');

        if (!sessionId) {
            // Non-initialization requests without a session ID should return 400 Bad Request
            this.onerror?.(new Error('Bad Request: Mcp-Session-Id header is required'));
            return this.createJsonErrorResponse(400, -32_000, 'Bad Request: Mcp-Session-Id header is required');
        }

        if (sessionId !== this.sessionId) {
            // Reject requests with invalid session ID with 404 Not Found
            this.onerror?.(new Error('Session not found'));
            return this.createJsonErrorResponse(404, -32_001, 'Session not found');
        }

        return undefined;
    }

    /**
     * Validates the `MCP-Protocol-Version` header on incoming requests.
     *
     * For initialization: Version negotiation handles unknown versions gracefully
     * (server responds with its supported version).
     *
     * For subsequent requests with `MCP-Protocol-Version` header:
     * - Accept if in supported list
     * - 400 if unsupported
     *
     * For HTTP requests without the `MCP-Protocol-Version` header:
     * - Accept and default to the version negotiated at initialization
     */
    private validateProtocolVersion(req: Request): Response | undefined {
        const protocolVersion = req.headers.get('mcp-protocol-version');

        if (protocolVersion !== null && !this._supportedProtocolVersions.includes(protocolVersion)) {
            const error = `Bad Request: Unsupported protocol version: ${protocolVersion} (supported versions: ${this._supportedProtocolVersions.join(', ')})`;
            this.onerror?.(new Error(error));
            return this.createJsonErrorResponse(400, -32_000, error);
        }
        return undefined;
    }

    /**
     * Settles the pending `Promise<Response>` of any JSON-response-mode POST
     * that is still in flight, so closing the transport cannot leave an HTTP
     * request hanging.
     *
     * In JSON response mode `handleRequest()` returns a promise that only
     * `send()` resolves. A stream mapping's `cleanup` deletes the entry
     * without settling that promise, so a `close()` while a POST is in flight
     * left the HTTP request open until the socket died, with the caller unable
     * to tell whether the request ran.
     *
     * The SSE path is deliberately not touched: a POST-initiated SSE stream
     * closing without a JSON-RPC response is the documented outcome of session
     * termination (`hosting:session:delete-cancels-inflight`), where the
     * request handler has been aborted and the request is therefore cancelled
     * rather than unanswered.
     */
    private settlePendingJsonResponses(): void {
        if (!this._enableJsonResponse || this._requestToStreamMapping.size === 0) {
            return;
        }

        // Group the outstanding ids by the stream that owes them a response:
        // a batched POST shares one stream across several request ids.
        const idsByStream = new Map<string, RequestId[]>();
        for (const [requestId, streamId] of this._requestToStreamMapping) {
            const ids = idsByStream.get(streamId);
            if (ids === undefined) {
                idsByStream.set(streamId, [requestId]);
            } else {
                ids.push(requestId);
            }
        }

        for (const [streamId, requestIds] of idsByStream) {
            const stream = this._streamMapping.get(streamId);
            if (stream?.resolveJson === undefined) {
                continue;
            }

            // An id that already has a response only reaches here as part of a
            // batch whose siblings are unanswered — reuse the real response
            // rather than overwriting it with an error.
            const messages = requestIds.map(
                requestId =>
                    this._requestResponseMap.get(requestId) ??
                    ({
                        jsonrpc: '2.0',
                        id: requestId,
                        error: {
                            code: -32_000,
                            message: 'Connection closed: the server transport closed before this request completed'
                        }
                    } satisfies JSONRPCMessage)
            );

            const headers: Record<string, string> = { 'Content-Type': 'application/json' };
            if (this.sessionId !== undefined) {
                headers['mcp-session-id'] = this.sessionId;
            }

            try {
                stream.resolveJson(Response.json(messages.length === 1 ? messages[0] : messages, { status: 200, headers }));
            } catch (error) {
                // Never let one undeliverable response stop the others being
                // settled, or close() from completing.
                this.onerror?.(error as Error);
            }
        }
    }

    async close(): Promise<void> {
        if (this._closed) {
            return;
        }
        this._closed = true;

        // Settle pending JSON-mode responses BEFORE the streams are torn
        // down — cleanup() drops the mapping without resolving the promise.
        this.settlePendingJsonResponses();

        // Close all SSE connections
        for (const { cleanup } of this._streamMapping.values()) {
            cleanup();
        }
        this._streamMapping.clear();

        // Clear any pending responses
        this._requestToStreamMapping.clear();
        this._requestResponseMap.clear();
        this.onclose?.();
    }

    /**
     * Close an SSE stream for a specific request, triggering client reconnection.
     * Use this to implement polling behavior during long-running operations -
     * client will reconnect after the retry interval specified in the priming event.
     */
    closeSSEStream(requestId: RequestId): void {
        const streamId = this._requestToStreamMapping.get(requestId);
        if (!streamId) return;

        const stream = this._streamMapping.get(streamId);
        if (stream) {
            stream.cleanup();
        }
    }

    /**
     * Close the standalone `GET` SSE stream, triggering client reconnection.
     * Use this to implement polling behavior for server-initiated notifications.
     */
    closeStandaloneSSEStream(): void {
        const stream = this._streamMapping.get(this._standaloneSseStreamId);
        if (stream) {
            stream.cleanup();
        }
    }

    async send(message: JSONRPCMessage, options?: { relatedRequestId?: RequestId }): Promise<void> {
        let requestId = options?.relatedRequestId;
        if (isJSONRPCResultResponse(message) || isJSONRPCErrorResponse(message)) {
            // If the message is a response, use the request ID from the message
            requestId = message.id;
        }

        // Check if this message should be sent on the standalone SSE stream (no request ID)
        // Ignore notifications from tools (which have relatedRequestId set)
        // Those will be sent via dedicated response SSE streams
        if (requestId === undefined) {
            // For standalone SSE streams, we can only send requests and notifications
            if (isJSONRPCResultResponse(message) || isJSONRPCErrorResponse(message)) {
                throw new Error('Cannot send a response on a standalone SSE stream unless resuming a previous client request');
            }

            // Generate and store event ID if event store is provided
            // Store even if stream is disconnected so events can be replayed on reconnect
            let eventId: string | undefined;
            if (this._eventStore) {
                // Stores the event and gets the generated event ID
                eventId = await this._eventStore.storeEvent(this._standaloneSseStreamId, message);
            }

            const standaloneSse = this._streamMapping.get(this._standaloneSseStreamId);
            if (standaloneSse === undefined) {
                // Stream is disconnected - event is stored for replay, nothing more to do
                return;
            }

            // Send the message to the standalone SSE stream — unless the
            // resumed stream's replay already delivered this exact eventId
            // (identity dedup; mirrors the per-request path below).
            if (
                standaloneSse.controller &&
                standaloneSse.encoder &&
                (eventId === undefined || !standaloneSse.replayedEventIds?.has(eventId))
            ) {
                this.writeSSEEvent(standaloneSse.controller, standaloneSse.encoder, message, eventId);
            }
            return;
        }

        // Get the response for this request
        const streamId = this._requestToStreamMapping.get(requestId);
        if (!streamId) {
            throw new Error(`No connection established for request ID: ${String(requestId)}`);
        }

        let stream = this._streamMapping.get(streamId);

        if (!this._enableJsonResponse) {
            // Store FIRST so request-related events emitted while the per-request
            // stream is disconnected (e.g. after `closeSSE()` or a transient
            // client drop) are replayed on Last-Event-ID reconnect — same
            // store-first semantics as the standalone path above. Storage is
            // keyed on request-in-flight (`_requestToStreamMapping` resolved
            // `streamId` above), not on whether a live SSE writer currently
            // exists: `_streamMapping` tracks the delivery target only. Per
            // 2025-11-25 transports.mdx, disconnection SHOULD NOT be
            // interpreted as the client cancelling its request.
            let eventId: string | undefined;
            if (this._eventStore) {
                eventId = await this._eventStore.storeEvent(streamId, message);
                // Re-read after the await: a Last-Event-ID reconnect during
                // storeEvent() may have registered a resumed stream under this
                // streamId (mirrors the standalone path's post-await read).
                stream = this._streamMapping.get(streamId);
            }
            // Write the event to the response stream — unless the resumed
            // stream's replay already delivered this exact eventId (the store
            // committed before replay scanned, so replay wrote it; identity
            // dedup only, no ordering assumption).
            if (stream?.controller && stream?.encoder && (eventId === undefined || !stream.replayedEventIds?.has(eventId))) {
                this.writeSSEEvent(stream.controller, stream.encoder, message, eventId);
            }
        }

        if (isJSONRPCResultResponse(message) || isJSONRPCErrorResponse(message)) {
            this._requestResponseMap.set(requestId, message);
            const relatedIds = [...this._requestToStreamMapping.entries()].filter(([_, sid]) => sid === streamId).map(([id]) => id);

            // Check if we have responses for all requests using this connection
            const allResponsesReady = relatedIds.every(id => this._requestResponseMap.has(id));

            if (allResponsesReady) {
                if (!stream) {
                    if (this._enableJsonResponse) {
                        // JSON-mode requires a resolveJson sink; with no stream entry the
                        // response is undeliverable.
                        throw new Error(`No connection established for request ID: ${String(requestId)}`);
                    }
                    if (!this._eventStore) {
                        // SSE-mode with no live writer and no event store: the
                        // response is undeliverable AND not stored. Surface via
                        // onerror so the drop is observable (matching pre-PR
                        // behaviour), then run the bookkeeping cleanup so the
                        // request id is retired.
                        this.onerror?.(
                            new Error(
                                `Response for request ID ${String(requestId)} is undeliverable: per-request stream is disconnected and no eventStore is configured`
                            )
                        );
                        for (const id of relatedIds) {
                            this._requestResponseMap.delete(id);
                            this._requestToStreamMapping.delete(id);
                        }
                        return;
                    }
                    // SSE-mode with no live writer and an event store configured:
                    // the response was stored above for replay on Last-Event-ID
                    // reconnect. Return cleanly after running the bookkeeping
                    // cleanup so the request id is retired.
                    for (const id of relatedIds) {
                        this._requestResponseMap.delete(id);
                        this._requestToStreamMapping.delete(id);
                    }
                    return;
                }
                if (this._enableJsonResponse && stream.resolveJson) {
                    // All responses ready, send as JSON
                    const headers: Record<string, string> = {
                        'Content-Type': 'application/json'
                    };
                    if (this.sessionId !== undefined) {
                        headers['mcp-session-id'] = this.sessionId;
                    }

                    const responses = relatedIds.map(id => this._requestResponseMap.get(id)!);

                    if (responses.length === 1) {
                        stream.resolveJson(Response.json(responses[0], { status: 200, headers }));
                    } else {
                        stream.resolveJson(Response.json(responses, { status: 200, headers }));
                    }
                    stream.cleanup();
                } else {
                    // End the SSE stream
                    stream.cleanup();
                }
                // Clean up
                for (const id of relatedIds) {
                    this._requestResponseMap.delete(id);
                    this._requestToStreamMapping.delete(id);
                }
            }
        }
    }
}
