/**
 * Requirements manifest for the e2e suite.
 *
 * Each entry documents one behavior the SDK must satisfy, links to the test
 * cases that prove it, and records known failures (where the SDK does not yet
 * meet the requirement) and structural skips (where a transport cannot express
 * the behavior).
 */

import type { Requirement } from './types';

/** Transports with a persistent server instance / standalone notification stream. */
const STATEFUL_TRANSPORTS = ['inMemory', 'stdio', 'streamableHttp', 'sse'] as const;

/** The Tasks extension specification (SEP-2663). */
const TASKS_SPEC = 'https://github.com/modelcontextprotocol/ext-tasks/blob/main/specification/draft/tasks.md';

/** The stable Skills extension page (SEP-2640) at the commit the SDK implements; entries append `L<line>`. */
const SKILLS_SPEC =
    'https://github.com/modelcontextprotocol/ext-skills/blob/c1aa87e4c381c82b99aa37471d0eae4ab50f9985/specification/stable/skills.mdx?plain=1#';

/** The Events extension (SEP-3415) at the commit the SDK implements; entries append `#<section-anchor>`. */
const EVENTS_SPEC =
    'https://github.com/modelcontextprotocol/modelcontextprotocol/blob/60b15c16f2e7265ea34ac51099dc5be62f734692/seps/3415-events-extension.md';

/** The cells every Events requirement runs on. */
const EVENTS_CELLS = {
    addedInSpecVersion: '2026-07-28',
    transports: ['entryModern'],
    note: "Events is served only on 2026-07-28, and entryModern is the arm whose client the harness pins to that revision; the other arms' 2026-07-28 cells connect a client that negotiates 2025-11-25 by default"
} as const;

export const REQUIREMENTS: Record<string, Requirement> = {
    'server-card:hosting': {
        source: 'https://github.com/modelcontextprotocol/ext-server-card/blob/28db12c/docs/discovery.md',
        behavior: 'The AI Catalog leads to the Server Card, and a matching ETag answers 304.',
        transports: ['streamableHttp'],
        note: 'The card is plain HTTP, so the test hosts its own server.'
    },

    // Tasks extension (io.modelcontextprotocol/tasks)
    'tasks:create:handle-then-completed': {
        source: TASKS_SPEC,
        behavior:
            'A server with the Tasks extension advertises it; a tool answers tools/call with a task handle (resultType "task", status working, ttlMs, pollIntervalMs), and tasks/get then reports the status message and, once completed, the result inline.',
        transports: ['entryModern'],
        addedInSpecVersion: '2026-07-28',
        note: 'The extension is served on 2026-07-28 requests only; entryModern is the modern-era arm.'
    },
    'tasks:input-required:update-resumes': {
        source: TASKS_SPEC,
        behavior:
            'A task that needs input reports input_required with its inputRequests on tasks/get; tasks/update with the answers resumes it. An answer that is not a valid result for the request it answers is refused with -32602 and changes nothing.',
        transports: ['entryModern'],
        addedInSpecVersion: '2026-07-28',
        note: 'The extension is served on 2026-07-28 requests only; entryModern is the modern-era arm.'
    },
    'tasks:failed:error-inlined': {
        source: TASKS_SPEC,
        behavior: 'A failed task reports status failed with its error inline on tasks/get.',
        transports: ['entryModern'],
        addedInSpecVersion: '2026-07-28',
        note: 'The extension is served on 2026-07-28 requests only; entryModern is the modern-era arm.'
    },
    'tasks:cancel:cooperative': {
        source: TASKS_SPEC,
        behavior:
            'tasks/cancel is acknowledged, the task reports cancelled and stays cancelled when the work settles afterwards; cancelling again is acknowledged.',
        transports: ['entryModern'],
        addedInSpecVersion: '2026-07-28',
        note: 'The extension is served on 2026-07-28 requests only; entryModern is the modern-era arm.'
    },
    'tasks:errors:unknown-task': {
        source: TASKS_SPEC,
        behavior: 'tasks/get, tasks/update and tasks/cancel answer -32602 for a task id the server does not know.',
        transports: ['entryModern'],
        addedInSpecVersion: '2026-07-28',
        note: 'The extension is served on 2026-07-28 requests only; entryModern is the modern-era arm.'
    },
    'tasks:capability:undeclared-refused': {
        source: TASKS_SPEC,
        behavior:
            'A request that did not declare the Tasks extension is refused with -32021: on tasks/get, and on tools/call for a tool that answers with a task handle, whose task is cancelled.',
        transports: ['entryModern'],
        addedInSpecVersion: '2026-07-28',
        note: 'The extension is served on 2026-07-28 requests only; entryModern is the modern-era arm.'
    },
    'typescript:tasks:input-request:needs-declared-capability': {
        source: 'sdk',
        behavior:
            'InMemoryTaskStore refuses an input request that needs a client capability the creating request did not declare: requireInput rejects, as the in-band input_required gate does with -32021.',
        transports: ['entryModern'],
        addedInSpecVersion: '2026-07-28',
        note: 'The extension is served on 2026-07-28 requests only; entryModern is the modern-era arm.'
    },
    'typescript:tasks:tool-with-output-schema': {
        source: 'sdk',
        behavior:
            'A tool that declares an outputSchema can answer with a task handle: the handle is not validated as the tool output, and the completed task carries the structured result. The client that started the task checks that result against the outputSchema, and rejects one that does not match.',
        transports: ['entryModern'],
        addedInSpecVersion: '2026-07-28',
        note: 'The extension is served on 2026-07-28 requests only; entryModern is the modern-era arm.'
    },
    'typescript:tasks:call-tool:param-headers': {
        source: 'https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http',
        behavior:
            'TasksClientExtension.callTool mirrors a tool argument declared with x-mcp-header into its Mcp-Param-{Name} HTTP header, as client.callTool does, so a task tool with such an argument is served over Streamable HTTP; a cold tool cache recovers with one refresh and retry.',
        transports: ['entryModern'],
        addedInSpecVersion: '2026-07-28',
        note: 'The header exists on 2026-07-28 Streamable HTTP only; read from the HTTP log of the modern entry.'
    },
    'typescript:tasks:with-skills': {
        source: 'sdk',
        behavior:
            'The Skills and Tasks extensions serve side by side on one server and one client: both capabilities are advertised, skills list, and a tool answers with a task that completes.',
        transports: ['entryModern'],
        addedInSpecVersion: '2026-07-28',
        note: 'The extension is served on 2026-07-28 requests only; entryModern is the modern-era arm.'
    },
    'typescript:tasks:legacy-era:not-served': {
        source: 'sdk',
        behavior:
            'On a 2025-11-25 connection the Tasks extension is not served: tasks/get and tasks/update answer -32601, and a tool that answers with a task handle fails with a tool error saying so.',
        transports: ['inMemory'],
        removedInSpecVersion: '2026-07-28',
        note: 'The extension needs the 2026-07-28 per-request envelope; one legacy transport is enough to show the refusal.'
    },
    // Extensions (SEP-3371 SDK extension points)
    'extensions:registration:duplicate-id': {
        source: 'https://github.com/modelcontextprotocol/modelcontextprotocol/pull/3371',
        behavior: 'A server or client given two extensions with the same id fails construction before setting either up.',
        transports: ['inMemory'],
        note: 'local API; the transport plays no part'
    },
    'extensions:registration:require': {
        source: 'https://github.com/modelcontextprotocol/modelcontextprotocol/pull/3371',
        behavior:
            'ctx.require(id) passes when the other extension is listed, before or after; when it is missing, construction fails naming it.',
        transports: ['inMemory'],
        note: 'local API; the transport plays no part'
    },
    'extensions:registration:refused-method-names': {
        source: 'https://github.com/modelcontextprotocol/modelcontextprotocol/pull/3371',
        behavior:
            'ctx.setRequestHandler refuses core request and notification names; a middleware hook throws a TypeError for a core request that travels the other way, and use() for a core notification.',
        transports: ['inMemory'],
        note: 'local API; the transport plays no part'
    },
    'extensions:middleware:order': {
        source: 'https://github.com/modelcontextprotocol/modelcontextprotocol/pull/3371',
        behavior:
            'Middleware on a request runs extension middleware first, in extension order, then middleware the application adds, then the handler; useIncoming() and the deprecated use() share that order.'
    },
    'extensions:middleware:outgoing:meta': {
        source: 'https://github.com/modelcontextprotocol/modelcontextprotocol/pull/3371',
        behavior: "Client middleware on tools/call can add _meta that reaches the server and read the _meta of the server's result."
    },
    'extensions:middleware:outgoing:early-return': {
        source: 'https://github.com/modelcontextprotocol/modelcontextprotocol/pull/3371',
        behavior: 'Client middleware that returns without calling next answers the caller, and the server is not called.'
    },
    'typescript:extensions:middleware:outgoing:input-required': {
        source: 'sdk',
        behavior: 'useOutgoing runs once per round of a multi-round-trip call; input_required reaches only a caller that allowed it.',
        addedInSpecVersion: '2026-07-28',
        transports: ['entryModern'],
        note: 'input_required exists on 2026-07-28 only'
    },
    'typescript:extensions:middleware:outgoing:param-headers': {
        source: 'sdk',
        behavior: 'Mcp-Param-* headers mirror the tool arguments as client middleware left them.',
        addedInSpecVersion: '2026-07-28',
        transports: ['entryModern'],
        note: 'Mcp-Param-* headers exist on 2026-07-28 over HTTP only'
    },
    'typescript:extensions:middleware:outgoing:shared-cache': {
        source: 'sdk',
        behavior:
            'A client with middleware on a cacheable method caches its results for itself, and neither writes them to nor serves them from a shared store.',
        addedInSpecVersion: '2026-07-28',
        transports: ['entryModern'],
        note: 'cache hints exist on 2026-07-28 only'
    },
    'extensions:registration:ids': {
        source: 'https://github.com/modelcontextprotocol/modelcontextprotocol/pull/3371',
        behavior: 'ctx.extensionIds lists every installed extension, including those not set up yet.',
        transports: ['inMemory'],
        note: 'local API; the transport plays no part'
    },
    'extensions:registration:require-capability': {
        source: 'https://github.com/modelcontextprotocol/modelcontextprotocol/pull/3371',
        behavior: 'connect rejects, naming both, until the core capability an extension requires is enabled.',
        transports: ['inMemory'],
        note: 'local API; the transport plays no part'
    },
    'extensions:registration:notification-names': {
        source: 'https://github.com/modelcontextprotocol/modelcontextprotocol/pull/3371',
        behavior: 'An extension cannot reuse a core or registered method name, as a request or as a notification.',
        transports: ['inMemory'],
        note: 'local API; the transport plays no part'
    },
    'extensions:middleware:meta-reaches-tool': {
        source: 'https://github.com/modelcontextprotocol/modelcontextprotocol/pull/3371',
        behavior: 'Changes that server middleware makes to _meta reach the tool callback.'
    },
    'extensions:middleware:outgoing:custom': {
        source: 'https://github.com/modelcontextprotocol/modelcontextprotocol/pull/3371',
        behavior: 'useOutgoing layers rewrite, answer or retry a custom request in order, and errors pass through.'
    },
    'extensions:middleware:outgoing:handshake': {
        source: 'https://github.com/modelcontextprotocol/modelcontextprotocol/pull/3371',
        behavior: 'useOutgoing wraps the initialize or server/discover request that connect sends.'
    },
    'extensions:middleware:outgoing:server': {
        source: 'https://github.com/modelcontextprotocol/modelcontextprotocol/pull/3371',
        behavior: 'useOutgoing wraps a request the server sends.',
        transports: ['inMemory'],
        note: 'needs a server-to-client request channel'
    },
    'extensions:middleware:outgoing:cancel': {
        source: 'https://github.com/modelcontextprotocol/modelcontextprotocol/pull/3371',
        behavior: 'Cancelling ends useOutgoing middleware and reaches the handler, also on a retry; a request still held is never sent.',
        transports: ['inMemory', 'stdio', 'entryModern'],
        note: 'covers cancelling by notification and by closing the stream'
    },
    'extensions:middleware:notifications': {
        source: 'https://github.com/modelcontextprotocol/modelcontextprotocol/pull/3371',
        behavior: 'useIncoming and useOutgoing rewrite or drop notifications in their own direction, in order, without ending the request.'
    },
    'typescript:extensions:middleware:outgoing:close': {
        source: 'sdk',
        behavior: 'A result still inside useOutgoing middleware reaches the caller when the connection drops, but not after close().',
        transports: ['inMemory', 'streamableHttp', 'entryModern'],
        note: 'needs a client transport that reports its own close, which the in-process stdio one does not'
    },
    'typescript:extensions:middleware:stray-messages': {
        source: 'sdk',
        behavior: 'Middleware decides the outcome when a response is repeated, or a request uses the name of a notification.',
        transports: ['inMemory'],
        note: 'local API; the transport plays no part'
    },
    'typescript:extensions:middleware:notification-errors': {
        source: 'sdk',
        behavior: 'Calling next after an await is an error, and a handler error reaches onerror once.',
        transports: ['inMemory'],
        note: 'local API; the transport plays no part'
    },
    'typescript:extensions:middleware:message-kind': {
        source: 'sdk',
        behavior:
            'useIncoming middleware skips a notification named like a request and the reverse, and must return a result for a request.',
        transports: ['inMemory'],
        note: 'local dispatch; the transport plays no part'
    },
    'extensions:middleware:listen': {
        source: 'https://github.com/modelcontextprotocol/modelcontextprotocol/pull/3371',
        behavior: 'Middleware can refuse subscriptions/listen and filter its stream, and ends when either side closes it.',
        addedInSpecVersion: '2026-07-28',
        transports: ['stdio', 'entryModern'],
        note: 'the body hosts serveStdio or createMcpHandler itself, to publish changes'
    },
    'extensions:middleware:events-stream': {
        source: 'https://github.com/modelcontextprotocol/modelcontextprotocol/pull/3371',
        behavior: 'Client middleware wraps events/stream and each event on it.',
        addedInSpecVersion: '2026-07-28',
        transports: ['entryModern'],
        note: 'Events exists on 2026-07-28 only'
    },
    'typescript:extensions:middleware:events-error': {
        source: 'sdk',
        behavior: 'Server middleware that throws for one pushed event skips it and reports the error, and the stream stays open.',
        addedInSpecVersion: '2026-07-28',
        transports: ['entryModern'],
        note: 'Events exists on 2026-07-28 only'
    },
    'typescript:extensions:middleware:events-active-error': {
        source: 'sdk',
        behavior: 'Server middleware that throws for notifications/events/active reports the error and ends the stream.',
        addedInSpecVersion: '2026-07-28',
        transports: ['entryModern'],
        note: 'Events exists on 2026-07-28 only'
    },
    'typescript:extensions:middleware:events-dropped': {
        source: 'sdk',
        behavior: 'A push stream keeps its heartbeat while server middleware drops every event.',
        addedInSpecVersion: '2026-07-28',
        transports: ['entryModern'],
        note: 'Events exists on 2026-07-28 only'
    },
    'typescript:extensions:middleware:outgoing:retry-loop': {
        source: 'sdk',
        behavior: 'Middleware that keeps retrying a refused next() does not stop timers from running.',
        transports: ['inMemory'],
        note: 'local API; the transport plays no part'
    },
    'extensions:setup:async-failure-fails-connect': {
        source: 'https://github.com/modelcontextprotocol/modelcontextprotocol/pull/3371',
        behavior: "When an extension's async setup rejects, connect rejects with that error.",
        transports: ['inMemory'],
        note: 'local API; the transport plays no part'
    },
    // Lifecycle & version negotiation

    'lifecycle:capability:client-not-declared': {
        transports: STATEFUL_TRANSPORTS,
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle#operation',
        behavior: 'The client rejects sending notifications or registering handlers for capabilities it did not declare.',
        note: 'Under stateless hosting each request is served by a new server instance, so state set up earlier in the session cannot be observed.'
    },
    'lifecycle:capability:server-not-advertised': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle#operation',
        behavior: 'The client rejects calls to methods (e.g. resources/list) for capabilities the server did not advertise.'
    },
    'lifecycle:initialize:basic': {
        entryExclusions: [{ arm: 'entryModern', reason: 'asserts-legacy-handshake' }],
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle#initialization',
        behavior:
            'Connecting sends initialize with the protocol version, client capabilities, and client info; the server responds with its own and the connection is established.'
    },
    'lifecycle:initialize:instructions': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle#initialization',
        behavior: 'A server may include an instructions string in the initialize result; the client exposes it.'
    },
    'lifecycle:initialized-notification': {
        entryExclusions: [{ arm: 'entryModern', reason: 'asserts-legacy-handshake' }],
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle#initialization',
        behavior: 'After successful initialization, the client sends exactly one initialized notification, before any non-ping request.'
    },
    'lifecycle:ping': {
        entryExclusions: [{ arm: 'entryModern', reason: 'method-not-in-modern-registry' }],
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/ping#behavior-requirements',
        behavior: 'ping in either direction returns an empty result.'
    },
    'lifecycle:version:downgrade': {
        entryExclusions: [{ arm: 'entryModern', reason: 'asserts-legacy-handshake' }],
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle#version-negotiation',
        behavior:
            'When the server returns an older supported protocol version, the client downgrades to it and the connection succeeds at that version.'
    },
    'lifecycle:version:match': {
        entryExclusions: [{ arm: 'entryModern', reason: 'asserts-legacy-handshake' }],
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle#version-negotiation',
        behavior:
            'When the server supports the requested protocol version it echoes that version in the initialize result, and the connection proceeds at that version.'
    },
    'lifecycle:version:reject-unsupported': {
        entryExclusions: [{ arm: 'entryModern', reason: 'asserts-legacy-handshake' }],
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle#version-negotiation',
        behavior: 'When server returns a protocolVersion the client does not support, connect rejects and the transport is closed.',
        knownFailures: [
            {
                transport: 'stdio',
                note: 'connect rejects but client.transport is not cleared on stdio (other transports clear it)'
            }
        ]
    },
    'lifecycle:capability:experimental-passthrough': {
        transports: STATEFUL_TRANSPORTS,
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle#capability-negotiation',
        behavior:
            'Server-declared capabilities.experimental entries (vendor-namespaced keys, arbitrary object values) survive the initialize handshake and are exposed verbatim via client.getServerCapabilities().experimental; an undeclared key reads as undefined. Symmetric for client→server via getClientCapabilities().',
        note: 'Under stateless hosting each request is served by a new server instance, so state set up earlier in the session cannot be observed.'
    },
    'lifecycle:connect:onerror-pre-handshake': {
        source: 'sdk',
        behavior:
            'Transport errors emitted after transport.start() but before client.connect() resolves are delivered to a client.onerror handler set prior to connect (Protocol wires transport.onerror before start() and before the initialize handshake).',
        transports: ['stdio'],
        note: 'The behavior itself is transport-agnostic but the garbage injection needs a real child process.'
    },
    'lifecycle:initialize:server-info': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle#initialization',
        behavior: 'The initialize result identifies the server: name and version, plus title when declared.'
    },
    'lifecycle:initialize:client-info': {
        source: 'sdk',
        behavior: "The client's name, version, and title are visible to server handlers after initialization.",
        transports: STATEFUL_TRANSPORTS,
        note: 'Under stateless hosting each request is served by a new server instance, so state set up earlier in the session cannot be observed.'
    },
    'lifecycle:version:server-fallback-latest': {
        entryExclusions: [{ arm: 'entryModern', reason: 'asserts-legacy-handshake' }],
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle#version-negotiation',
        behavior:
            'An initialize request carrying a protocol version the server does not support is answered with another version the server supports — the latest one — rather than an error.'
    },
    'lifecycle:pre-initialization-ordering': {
        entryExclusions: [{ arm: 'entryModern', reason: 'asserts-legacy-handshake' }],
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle#initialization',
        behavior:
            'Before initialization completes, the client sends no requests other than pings, and the server sends no requests other than pings and logging.'
    },
    'lifecycle:initialize:capabilities:minimal': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle#capability-negotiation',
        behavior: 'A server with no feature handlers advertises no feature capabilities.'
    },
    'typescript:server:get-client-capabilities': {
        source: 'sdk',
        behavior:
            'After initialize, Server.getClientCapabilities() returns the capabilities object the client sent in InitializeRequest.params.capabilities; before initialize it returns undefined. Servers use this to gate optional features (e.g. dynamic registration) on what the connected client declared.',
        transports: STATEFUL_TRANSPORTS,
        note: 'Under stateless hosting each request is served by a new server instance, so state set up earlier in the session cannot be observed.'
    },
    'typescript:server:get-negotiated-protocol-version': {
        source: 'sdk',
        behavior:
            'After initialize, Server.getNegotiatedProtocolVersion() returns the protocol version the server responded with; before initialize it returns undefined. Matches the Client-side getter.',
        transports: STATEFUL_TRANSPORTS,
        note: 'Under stateless hosting each request is served by a new server instance, so state set up earlier in the session cannot be observed.'
    },

    // Protocol primitives: cancellation, timeout, progress, errors, _meta

    'protocol:cancel:abort-signal': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/cancellation#cancellation-flow',
        behavior:
            'Cancelling an in-flight request through the client API sends notifications/cancelled with the request id and fails the local call.',
        removedInSpecVersion: '2026-07-28',
        supersededBy: 'protocol:cancel:http-stream-close',
        note: '2026-07-28 makes Streamable-HTTP cancellation a per-request stream-close (no notifications/cancelled on the wire); the supersedes link names that surface. stdio at the modern era still POSTs cancelled but no modern stdio cell exists in the matrix yet.'
    },
    'protocol:cancel:handler-abort-propagates': {
        transports: STATEFUL_TRANSPORTS,
        source: 'sdk',
        behavior: 'On the receiving side, a cancellation notification stops the running request handler.',
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'protocol:cancel:initialize-not-cancellable': {
        transports: ['inMemory'],
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/cancellation#behavior-requirements',
        behavior: 'The client never sends notifications/cancelled for the initialize request.',
        note: "The behavior itself is transport-agnostic (shared/protocol.ts), but the test must tap the client's outbound messages before connect() resolves, which only the in-memory wiring supports."
    },
    'protocol:cancel:late-response-ignored': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/cancellation#timing-considerations',
        behavior:
            'A response that arrives after the sender issued notifications/cancelled is ignored; the request stays failed and no error is raised.',
        knownFailures: [
            {
                note: 'late response after cancellation fires client.onerror; spec says silently ignore'
            }
        ]
    },
    'protocol:cancel:unknown-id-ignored': {
        entryExclusions: [
            {
                arm: 'entryModern',
                reason: 'method-not-in-modern-registry',
                note: 'The body proves liveness after the ignored cancellation with ping, which the 2026-07-28 registry deletes; the ignored-cancellation behavior itself is still modern.'
            }
        ],
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/cancellation#error-handling',
        behavior:
            'The receiver silently ignores a cancellation notification referencing an unknown or already-completed request id; no error response is sent and no exception is raised.'
    },
    'typescript:client:connect:prior-zero-roundtrip': {
        source: 'sdk',
        behavior:
            "connect(transport, { prior: { kind: 'modern', discover } }) against a 2026-07-28 server is zero-round-trip: a fresh client supplied with a previously-obtained DiscoverResult (wrapped as a PriorDiscovery verdict) connects without putting any HTTP exchange on the wire, adopts the modern era directly, and callTool round-trips immediately. The modern verdict requires a modern overlap — none throws SdkError(EraNegotiationFailed) (no legacy fallback).",
        transports: ['entryModern'],
        addedInSpecVersion: '2026-07-28',
        note: "Runs on the entryModern arm; the wired (negotiating) client is the bootstrap that obtains the DiscoverResult, then a fresh worker client connects to the same harness-hosted endpoint via wired.url + a fresh StreamableHTTPClientTransport over wired.fetch with { prior: { kind: 'modern', discover } }. The zero-round-trip clause is asserted on the arm-recorded httpLog length."
    },
    'typescript:client:raw-result-type-first': {
        source: 'sdk',
        behavior:
            'A raw input_required result body through the full client path surfaces the discriminated kind as a typed local error (UNSUPPORTED_RESULT_TYPE with data.resultType) — never an empty-content success, on any spec-version axis.',
        transports: ['inMemory', 'streamableHttp'],
        note: 'The client funnel inspects the raw resultType before schema validation, closing the masking hazard where the tools/call result schema would default content to [] and report a hollow success. Raw relay servers stand in for a 2026-era peer; the streamableHttp leg uses a hand handler (custom fetch), so the cells exercise both an in-process and an HTTP response path.'
    },
    'typescript:protocol:error:connection-closed': {
        source: 'sdk',
        behavior: 'Closing the transport invokes onclose and rejects all in-flight requests with ErrorCode.ConnectionClosed.',
        knownFailures: [
            {
                transport: 'stdio',
                note: 'in-process stdio does not fire client.onclose after close()'
            }
        ]
    },
    'protocol:error:internal-error': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic#responses',
        behavior: 'An unhandled exception in a request handler is returned to the caller as JSON-RPC error -32603 Internal error.'
    },
    'protocol:error:invalid-params': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic#responses',
        behavior: 'A request with malformed params is answered with JSON-RPC error -32602 Invalid params.'
    },
    'protocol:error:method-not-found': {
        entryExclusions: [{ arm: 'entryModern', reason: 'modern-error-surface' }],
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic#responses',
        behavior: 'A request whose method has no registered handler is answered with a METHOD_NOT_FOUND error.'
    },
    'protocol:error:reconnect-no-stale-timers': {
        transports: STATEFUL_TRANSPORTS,
        source: 'sdk',
        behavior: 'Reconnecting on the same Protocol instance after close does not leave stale timers that fire spurious cancellations.',
        note: 'Under stateless hosting each request is served by a new server instance, so state set up earlier in the session cannot be observed.'
    },
    'protocol:progress:callback': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/progress#progress-flow',
        behavior:
            "Progress notifications emitted by a handler during a request are delivered to the caller's progress callback, in order, with their progress, total, and message."
    },
    'typescript:protocol:progress:token-injected': {
        source: 'sdk',
        behavior: 'Passing onprogress causes a progressToken to be injected into request _meta, preserving existing _meta fields.'
    },
    'protocol:progress:token-unique': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/progress#progress-flow',
        behavior: 'Concurrent in-flight requests that each supply a progress callback carry distinct progress tokens.'
    },
    'protocol:timeout:basic': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle#timeouts',
        behavior: 'A request that exceeds its read timeout fails with a request-timeout error instead of waiting forever for the response.'
    },
    'protocol:timeout:max-total': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle#timeouts',
        behavior: 'A maximum total timeout is enforced even when progress notifications keep arriving.'
    },
    'protocol:timeout:reset-on-progress': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle#timeouts',
        behavior: "When configured to do so, each progress notification resets the request's read timeout."
    },
    'protocol:timeout:sends-cancellation': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle#timeouts',
        behavior: 'When a request times out, the sender issues notifications/cancelled for that request before failing the local call.',
        removedInSpecVersion: '2026-07-28',
        supersededBy: 'protocol:cancel:http-stream-close',
        note: '2026-07-28 makes Streamable-HTTP timeout cancellation a per-request stream-close (no notifications/cancelled on the wire); the supersedes link names that surface.'
    },
    'protocol:cancel:http-stream-close': {
        source: 'https://modelcontextprotocol.io/specification/draft/basic/patterns/cancellation#transport-specific-cancellation',
        behavior:
            'On a 2026-07-28 Streamable HTTP connection, cancelling an in-flight client request (caller signal or timeout) closes that request’s SSE response stream as the spec cancellation signal; no notifications/cancelled message is sent on the wire and the local call fails.',
        transports: ['entryModern'],
        addedInSpecVersion: '2026-07-28',
        supersedes: ['protocol:cancel:abort-signal', 'protocol:timeout:sends-cancellation'],
        note: 'Streamable-HTTP only; stdio at the modern era still POSTs notifications/cancelled (no modern stdio cell exists in the matrix yet).'
    },
    'mcpserver:onerror:reach-through': {
        entryExclusions: [
            {
                arm: 'entryModern',
                reason: 'requires-session',
                note: 'The body delivers stray responses to a connected instance; on the modern path the entry classifier rejects posted responses before any per-request instance exists.'
            }
        ],
        source: 'sdk',
        behavior:
            'Setting mcpServer.server.onerror (or server.onerror on raw Server) receives both transport-level errors and protocol/handler errors (uncaught notification handler, failed-to-send-response, unknown-message-id). The reach-through via McpServer.server is the supported access path until McpServer exposes onerror directly.'
    },
    'protocol:custom-method:notification': {
        transports: STATEFUL_TRANSPORTS,
        source: 'sdk',
        behavior:
            "server.notification({method:'x/custom', params}) reaches a client.setNotificationHandler(CustomSchema, ...) registered for that non-spec method; the handler fires with Zod-parsed params and no capability error is raised on either side.",
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'protocol:custom-method:request': {
        source: 'sdk',
        behavior:
            "A user-defined request schema registered via server.setRequestHandler(CustomSchema, h) is dispatched when client.request({method:'x/custom', params}, CustomResultSchema) is called; the handler's return value is parsed by the result schema and resolved to the caller. Capability checks do not reject non-spec method names."
    },
    'protocol:custom-method:roundtrip': {
        entryExclusions: [
            {
                arm: 'entryModern',
                reason: 'modern-error-surface',
                note: 'The custom-method round trip itself serves fine; the body also asserts the -32601 surface for a never-registered method, which differs on the modern path.'
            }
        ],
        source: 'sdk',
        behavior:
            "server.setRequestHandler with a schema whose method literal is NOT in the MCP spec registers a handler; client.request({method:'<custom>'}, ResultSchema) returns the handler's result, not -32601 MethodNotFound. Capability assertions on both sides pass through unknown methods."
    },
    'protocol:custom-notification:roundtrip': {
        source: 'sdk',
        behavior:
            "server.setNotificationHandler(CustomNotifSchema, h) registers a handler for a non-spec method; client.notification({method:'myorg/event', params}) delivers to it and h receives the schema-parsed notification."
    },
    'protocol:error:data-roundtrip': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic#responses',
        behavior:
            'A request handler that throws McpError(code, message, data) produces a JSON-RPC error whose error.data equals the thrown data; the client-side rejection is an McpError with .data deep-equal to the original object.'
    },
    'protocol:fallback-notification-handler': {
        source: 'sdk',
        behavior:
            'Setting fallbackNotificationHandler on a Client/Server receives any inbound notification whose method has no registered handler; notifications with a method-specific handler do not reach it.'
    },
    'protocol:handler:re-register-replaces': {
        transports: STATEFUL_TRANSPORTS,
        source: 'sdk',
        behavior:
            'Calling setRequestHandler() twice for the same method replaces the prior handler (no throw, no chaining); subsequent inbound requests dispatch only to the latest handler.',
        note: 'Under stateless hosting each request is served by a new server instance, so state set up earlier in the session cannot be observed.'
    },
    'protocol:request-handler:override-builtin': {
        entryExclusions: [{ arm: 'entryModern', reason: 'method-not-in-modern-registry' }],
        source: 'sdk',
        behavior:
            'server.setRequestHandler() for a spec method that has a built-in handler (initialize, ping, logging/setLevel) replaces that handler; the user-supplied result is what the client receives. No throw on re-registration.'
    },

    // Tools

    'tools:call:content:audio': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/tools#audio-content',
        behavior: 'A tool result can carry audio content: base64 data with a mimeType.'
    },
    'tools:call:content:embedded-resource': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/tools#embedded-resources',
        behavior: 'A tool result can carry an embedded resource with full text or blob contents.'
    },
    'tools:call:content:image': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/tools#image-content',
        behavior: 'A tool result can carry image content: base64 data with a mimeType.'
    },
    'tools:call:content:mixed': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/tools#tool-result',
        behavior: 'A tool result can carry multiple content blocks of different types; order is preserved.'
    },
    'tools:call:content:resource-link': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/tools#resource-links',
        behavior: 'A tool result can carry a resource_link content block referencing a resource by URI.'
    },
    'tools:call:content:text': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/tools#text-content',
        behavior: 'tools/call delivers arguments to the tool handler and returns its text content to the caller.'
    },
    'tools:call:elicitation-roundtrip': {
        transports: STATEFUL_TRANSPORTS,
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation#user-interaction-model',
        behavior: "A tool handler that issues an elicitation receives the client's result and can embed it in the tool call result.",
        removedInSpecVersion: '2026-07-28',
        supersededBy: 'elicitation:mrtr:form:basic',
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'tools:call:is-error': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/tools#error-handling',
        behavior:
            'A tool execution failure is returned as a result with isError true and the failure described in content, not as a JSON-RPC error.'
    },
    'tools:call:logging-mid-execution': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/utilities/logging#log-message-notifications',
        behavior:
            "Log notifications emitted by a tool handler during execution reach the client's logging callback before the tool result returns."
    },
    'tools:call:omitted-args:all-optional': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/tools#calling-tools',
        behavior:
            'tools/call that omits the arguments field entirely for a tool whose input schema fields are all optional runs the handler with an empty object and returns its result.'
    },
    'tools:call:omitted-args:required': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/tools#error-handling',
        behavior:
            'tools/call that omits the arguments field entirely for a tool with a required argument is answered as a tool execution error (isError: true) whose content names the missing argument, without invoking the handler.'
    },
    'tools:call:progress': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/progress#progress-flow',
        behavior: "Progress notifications emitted by a tool handler reach the caller's progress callback before the tool result returns."
    },
    'tools:call:sampling-roundtrip': {
        transports: STATEFUL_TRANSPORTS,
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/client/sampling',
        behavior:
            "A tool handler that issues a sampling request receives the client's completion and can embed it in the tool call result.",
        removedInSpecVersion: '2026-07-28',
        supersededBy: 'sampling:mrtr:create:basic',
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'tools:call:structured-content': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/tools#structured-content',
        behavior: 'A tool result can carry structuredContent alongside content; the client receives both.'
    },
    'tools:call:structured-content:text-mirror': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/tools#structured-content',
        behavior: 'A tool returning structured content also returns the serialized JSON as a text content block.'
    },
    'server:tools:structured-content:text-when-content-omitted': {
        source: 'https://modelcontextprotocol.io/specification/draft/server/tools#structured-content',
        behavior:
            'A McpServer tool whose handler returns structuredContent but omits content gets a single {type:"text", text: JSON.stringify(structuredContent)} block, so the result carries the serialized JSON the spec asks for. A handler that returns object structuredContent with content, even an empty array, keeps the content it supplied.'
    },
    'tools:call:unknown-name': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/tools#error-handling',
        behavior: 'tools/call for a name the server does not recognise returns a JSON-RPC error.'
    },
    'tools:capability:declared': {
        entryExclusions: [
            {
                arm: 'entryModern',
                reason: 'legacy-only-vocabulary',
                note: 'server/discover deliberately omits the listChanged capability flag this body asserts.'
            }
        ],
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/tools#capabilities',
        behavior: 'A server that exposes tools declares the tools capability (optionally with listChanged) in its InitializeResult.'
    },
    'tools:input-schema:json-schema-2020-12': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/tools#tool',
        behavior:
            'A tool registered with a JSON Schema 2020-12 inputSchema (nested objects, $defs references) is discoverable and callable.'
    },
    'tools:input-schema:preserve-additional-properties': {
        source: 'sdk',
        behavior: 'tools/list preserves inputSchema additionalProperties as registered.'
    },
    'tools:input-schema:preserve-defs': {
        source: 'sdk',
        behavior: 'tools/list preserves inputSchema $defs as registered.'
    },
    'tools:input-schema:preserve-schema-dialect': {
        source: 'sdk',
        behavior: 'tools/list preserves the inputSchema $schema dialect URI as registered.'
    },
    'tools:list-changed': {
        transports: STATEFUL_TRANSPORTS,
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/tools#list-changed-notification',
        behavior: "When the tool set changes, the server sends notifications/tools/list_changed and it reaches the client's handler.",
        removedInSpecVersion: '2026-07-28',
        supersededBy: 'tools:listen:list-changed',
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'tools:list:basic': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/tools#listing-tools',
        behavior: 'tools/list returns the registered tools with name, description, and inputSchema.'
    },
    'tools:list:metadata': {
        entryExclusions: [
            {
                arm: 'entryModern',
                reason: 'legacy-only-vocabulary',
                note: 'The 2026-07-28 wire deletes tools[].execution (taskSupport), which this body asserts round-trips.'
            }
        ],
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/tools#tool',
        behavior:
            'tools/list includes title, annotations (readOnlyHint, destructiveHint, idempotentHint, openWorldHint), _meta, icons, and execution.taskSupport when set.'
    },
    'tools:list:pagination': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/tools#listing-tools',
        behavior:
            'tools/list supports cursor pagination: the nextCursor returned by a list handler round-trips back to the handler as an opaque cursor until the listing is exhausted.'
    },
    'tools:call:concurrent': {
        source: 'sdk',
        behavior:
            'Multiple tool calls in flight on one session are dispatched concurrently, and each caller receives the response to its own request.'
    },

    // Tools: SDK guarantees

    'client:output-schema:skip-on-error': {
        source: 'sdk',
        behavior: 'The client skips structured-content validation when the tool result has isError true.'
    },
    'client:output-schema:validate': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/tools#output-schema',
        behavior:
            "A tool result whose structuredContent does not conform to the tool's declared outputSchema is rejected by the client: the call raises instead of returning the invalid result."
    },
    'client:output-schema:missing-structured': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/tools#output-schema',
        behavior: 'A tool that declares an output schema but returns no structuredContent fails client-side validation.'
    },
    'mcpserver:output-schema:missing-structured': {
        source: 'sdk',
        behavior: 'A tool with an output schema whose function returns no structured content produces a server error.'
    },
    'typescript:mcpserver:output-schema:server-validate': {
        source: 'sdk',
        behavior: 'McpServer validates structuredContent against outputSchema before returning; mismatch produces a server error.'
    },
    'mcpserver:output-schema:skip-on-error': {
        source: 'sdk',
        behavior: 'Server-side output schema validation is skipped when the tool returns an isError result.'
    },

    // Tools: JSON Schema 2020-12 validator posture (SEP-1613 / SEP-2106)

    'client:jsonschema:same-document-ref-ok': {
        source: 'https://modelcontextprotocol.io/specification/draft/server/tools#output-schema',
        behavior:
            'A tool whose advertised outputSchema uses same-document $ref ("#/$defs/…" or "#anchor") compiles on the client and validates structuredContent against the referenced subschema.'
    },
    'client:jsonschema:unsupported-dialect-graceful': {
        source: 'sdk',
        behavior:
            'A tool whose advertised outputSchema declares a $schema dialect URI the built-in validator does not recognise (2020-12, 2019-09, draft-07, and draft-06 are supported) is refused gracefully on the client: callTool throws InvalidParams with a clear "unsupported dialect" message instead of having the underlying engine fail opaquely.'
    },
    'client:jsonschema:bad-schema-isolates-tool': {
        source: 'sdk',
        behavior:
            'One bad outputSchema in a tools/list response (a schema the validator engine refuses to compile — e.g. an unresolvable external $ref) does not poison the listing: tools/list resolves with every tool present, callTool on the bad tool throws InvalidParams, and callTool on the other tools succeeds.'
    },
    'client:jsonschema:non-object-output': {
        transports: ['entryModern'],
        addedInSpecVersion: '2026-07-28',
        source: 'https://modelcontextprotocol.io/specification/draft/server/tools#output-schema',
        behavior:
            'A tool whose advertised outputSchema has a non-object root (e.g. type:"array") is accepted by the client validator on the 2026-07-28 era: structuredContent matching that root validates and is returned typed unknown.',
        note: 'Restricted to the entryModern arm because the 2025-era wire codec keeps outputSchema/structuredContent at their type:"object" / Record shapes (byte-identity), so a non-object root only round-trips natively on the 2026-07-28 path.'
    },
    'client:jsonschema:2020-12:prefixItems': {
        transports: ['entryModern'],
        addedInSpecVersion: '2026-07-28',
        source: 'https://modelcontextprotocol.io/specification/draft/server/tools#output-schema',
        behavior:
            'The default client validator enforces JSON Schema 2020-12 vocabulary: a tool whose advertised outputSchema uses prefixItems rejects structuredContent that violates the per-index item schemas (a draft-07 engine with strict:false would silently ignore prefixItems and accept).',
        note: 'Restricted to the entryModern arm because the array-typed outputSchema/structuredContent only round-trip natively on the 2026-07-28 wire codec.'
    },
    'client:jsonschema:dialect:default-is-2020-12': {
        transports: ['entryModern'],
        addedInSpecVersion: '2026-07-28',
        source: 'https://modelcontextprotocol.io/specification/draft/server/tools#output-schema',
        behavior:
            'A tool whose advertised outputSchema declares no $schema is validated by the client with the 2020-12 engine (the default): a 2020-12-only keyword (prefixItems) in the schema is enforced, so structuredContent violating it causes callTool to throw InvalidParams.',
        note: 'Restricted to the entryModern arm so the schema (carrying prefixItems) round-trips through the 2026-07-28 wire codec verbatim.'
    },
    'client:jsonschema:falsy-structured-content-validated': {
        transports: ['entryModern'],
        addedInSpecVersion: '2026-07-28',
        source: 'https://modelcontextprotocol.io/specification/draft/server/tools#structured-content',
        behavior:
            'A falsy structuredContent value (0, false, "", null) is treated as present by the client and validated against the cached outputSchema — the presence check is `=== undefined`, not falsy, so a tool returning structuredContent: 0 against outputSchema {type:"integer"} resolves with the value rather than throwing "did not return structured content".',
        note: 'Restricted to the entryModern arm because primitive structuredContent only round-trips natively on the 2026-07-28 wire codec.'
    },
    'server:jsonschema:array-structured-content-textfallback': {
        transports: ['entryModern'],
        addedInSpecVersion: '2026-07-28',
        source: 'https://modelcontextprotocol.io/specification/draft/server/tools#structured-content',
        behavior:
            'A McpServer tool whose handler returns array-typed structuredContent and no text content has a {type:"text", text: JSON.stringify(structuredContent)} block auto-appended (the SEP-2106 backward-compatibility fallback) so legacy-style consumers still receive a rendering. An author-supplied text block suppresses the auto-append.',
        note: 'Runs on the entryModern arm so the array structuredContent round-trips natively.'
    },
    'server:jsonschema:primitive-structured-content': {
        transports: ['entryModern'],
        addedInSpecVersion: '2026-07-28',
        source: 'https://modelcontextprotocol.io/specification/draft/server/tools#structured-content',
        behavior:
            'A McpServer tool whose handler returns primitive (string / number / boolean / null) structuredContent round-trips on the 2026-07-28 era: the value reaches the client as typed unknown and the auto TextContent fallback carries its JSON serialisation.',
        note: 'Runs on the entryModern arm so a non-object structuredContent round-trips natively.'
    },
    '2025:jsonschema:non-object-output-wrapped': {
        transports: ['entryStateless'],
        removedInSpecVersion: '2026-07-28',
        source: 'sdk',
        behavior:
            'On a 2025-era listing, a McpServer tool registered with a non-object-root outputSchema has the outputSchema wrapped in {type:"object",properties:{result:<natural>},required:["result"]} (the SEP-2106 legacy interop envelope): the tool stays listed, the schema is valid 2025 wire data, and a 2025 client can compile/validate against the wrapped shape.',
        note: 'Bounded to the 2025-11-25 axis on the entryStateless arm: a statement about what 2025-era clients see when served by a SEP-2106-aware server.'
    },
    '2025:jsonschema:non-object-structured-content-wrapped': {
        transports: ['entryStateless'],
        removedInSpecVersion: '2026-07-28',
        source: 'sdk',
        behavior:
            'On a 2025-era tools/call, a McpServer tool whose handler returns non-object structuredContent (array/primitive/null) has the auto-TextContent fallback injected and the structuredContent wrapped as {result:<value>}: the result satisfies both the 2025 wire shape (object-only) and the wrapped outputSchema advertised in tools/list.',
        note: 'Bounded to the 2025-11-25 axis on the entryStateless arm. The result-side mirror of the legacy outputSchema wrap.'
    },
    '2025:jsonschema:ref-rewrite-on-wrap': {
        transports: ['entryStateless'],
        removedInSpecVersion: '2026-07-28',
        source: 'sdk',
        behavior:
            'On a 2025-era listing, a non-object outputSchema with same-document $ref JSON Pointers ("#", "#/…") wrapped under #/properties/result has every such $ref rewritten to keep resolving: the wrapped schema compiles on the client and validates the wrapped {result:…} structuredContent.',
        note: 'Bounded to the 2025-11-25 axis on the entryStateless arm. Mirrors the C# SDK TransformOutputSchemaForLegacyWire.'
    },
    '2025:jsonschema:ref-rewrite-scope': {
        transports: ['entryStateless'],
        removedInSpecVersion: '2026-07-28',
        source: 'sdk',
        behavior:
            'The legacy-wrap $ref rewrite is position-aware: it applies to $ref AND $dynamicRef in subschema positions, but NOT to keyword-position data (const/enum/default/examples) where a {$ref:…} is a literal value; a property NAMED default/const under properties/$defs IS recursed into. The rewrite is $id-scoped: a natural schema (or any subtree) carrying $id keeps its same-document refs unrewritten — they resolve against the embedded base, not the wrapper root.',
        note: 'Bounded to the 2025-11-25 axis on the entryStateless arm. Goes beyond the C# RewriteRefPointers on both points.'
    },
    '2025:jsonschema:schemaless-non-object-sc-wrapped': {
        transports: ['entryStateless'],
        removedInSpecVersion: '2026-07-28',
        source: 'sdk',
        behavior:
            'On a 2025-era tools/call, a tool with NO advertised outputSchema whose handler returns non-object structuredContent (array/primitive/null) has the value wrapped as {result:<value>} regardless: the 2025 wire shape requires structuredContent to be an object, so the projection wraps on value shape alone when there is no schema to consult.',
        note: 'Bounded to the 2025-11-25 axis on the entryStateless arm. The schema-less twin of 2025:jsonschema:non-object-structured-content-wrapped.'
    },
    '2025:jsonschema:wrap-follows-schema-not-value': {
        transports: ['entryStateless'],
        removedInSpecVersion: '2026-07-28',
        source: 'sdk',
        behavior:
            'On the 2025 era, a McpServer tool whose outputSchema has a non-object root (e.g. z.union([z.object(...), z.string()]) → typeless {anyOf:[…]}) wraps EVERY structuredContent value as {result:<value>} — including object-valued results — so the result always satisfies the wrapped outputSchema advertised in tools/list. The wrap predicate follows the per-tool schema decision, not the runtime value shape.',
        note: 'Bounded to the 2025-11-25 axis on the entryStateless arm. The schema-side mirror is 2025:jsonschema:non-object-output-wrapped.'
    },
    '2025:jsonschema:ref-to-object-not-wrapped': {
        transports: ['entryStateless'],
        removedInSpecVersion: '2026-07-28',
        source: 'sdk',
        behavior:
            'On the 2025 era, a McpServer tool whose outputSchema root is a same-document $ref to a $defs or definitions entry of type "object" (what zod writes for z.object(...).meta({ id })), or a union of such refs, is advertised with type:"object" at the root and returns its object structuredContent unwrapped, like the same schema written inline. A $ref to a non-object entry is still wrapped.',
        note: 'Bounded to the 2025-11-25 axis on the entryStateless arm.'
    },
    'server:jsonschema:union-output-natural': {
        transports: ['entryModern'],
        addedInSpecVersion: '2026-07-28',
        source: 'sdk',
        behavior:
            'On the 2026 era, a McpServer tool whose outputSchema is z.union([z.object(...), z.string()]) advertises the natural typeless {anyOf:[…]} root and returns structuredContent unwrapped on both branches (object and string); the era-agnostic auto-TextContent fallback still fires for the non-object branch.',
        note: 'Runs on the entryModern arm so the typeless-root outputSchema and primitive structuredContent round-trip natively.'
    },

    'mcpserver:tool:duplicate-name': {
        source: 'sdk',
        behavior: 'Registering a tool with a name already in use is rejected at registration time.'
    },
    'typescript:mcpserver:tool:extra': {
        source: 'sdk',
        behavior:
            'Tool handlers receive RequestHandlerExtra with sessionId, requestId, signal, sendNotification, and (when applicable) authInfo and requestInfo.'
    },
    'mcpserver:tool:handle-update': {
        transports: STATEFUL_TRANSPORTS,
        source: 'sdk',
        behavior:
            'The handle returned by registerTool can .update() description/schema/handler; changes reflect in subsequent tools/list and tools/call and trigger list_changed.',
        note: 'Under stateless hosting each request is served by a new server instance, so state set up earlier in the session cannot be observed.'
    },
    'typescript:mcpserver:tool:handler-throws': {
        source: 'sdk',
        behavior: "A tool handler that throws is converted to {isError:true, content:[{type:'text', text:<message>}]}."
    },
    'mcpserver:tool:input-validation': {
        source: 'sdk',
        behavior:
            "Arguments that fail the tool's input validation produce a tool execution error (isError true with the validation failure described in content) without invoking the function."
    },
    'mcpserver:tool:naming-validation': {
        source: 'sdk',
        behavior: "Registering a tool whose name violates the spec's tool-naming conventions emits a warning; registration still succeeds."
    },
    'mcpserver:tool:missing-client-capability-error': {
        source: 'https://modelcontextprotocol.io/specification/draft/basic#_meta',
        behavior:
            'On 2026-07-28, a tool that throws MissingRequiredClientCapabilityError answers tools/call with JSON-RPC error -32021 and its requiredCapabilities, not an isError tool result.',
        transports: ['entryModern'],
        addedInSpecVersion: '2026-07-28',
        supersedes: ['typescript:mcpserver:tool:missing-client-capability-error:legacy'],
        note: 'entryModern is the arm that serves 2026-07-28 requests.'
    },
    'typescript:mcpserver:tool:missing-client-capability-error:legacy': {
        source: 'sdk',
        behavior:
            'On 2025-11-25, which does not define -32021, a tool that throws MissingRequiredClientCapabilityError answers with an isError tool result carrying the message, like any other throw.',
        removedInSpecVersion: '2026-07-28',
        supersededBy: 'mcpserver:tool:missing-client-capability-error'
    },
    'mcpserver:tool:url-elicitation-error': {
        source: 'sdk',
        behavior:
            'A tool function that raises the URL-elicitation-required error surfaces to the caller as error -32042 with the elicitation parameters intact.',
        removedInSpecVersion: '2026-07-28',
        supersededBy: 'typescript:mrtr:url-elicitation:no-32042-on-2026',
        note: 'The body asserts the legacy -32042 error surface; on the 2026-07-28 era URL elicitation rides multi round-trip results instead (the supersedes link names that surface).'
    },
    'typescript:mcpserver:tool:schema-variants': {
        source: 'sdk',
        behavior:
            'inputSchema accepts Zod union, intersection, nested-object, preprocess, transform, and pipe schemas; validation/coercion runs before the handler.'
    },
    'client:call-tool:compat-result-schema': {
        source: 'sdk',
        behavior:
            'Client.callTool(params, CompatibilityCallToolResultSchema) accepts a legacy protocol-2024-10-07 result ({toolResult: ...}, no content[]) without throwing and returns the parsed toolResult field.',
        deferred:
            'removed in v2: Client.callTool() no longer takes a result-schema parameter, so the legacy {toolResult} compatibility path is not reachable from the public API.'
    },
    'mcpserver:tool:variadic-forms': {
        source: 'sdk',
        behavior:
            'Deprecated McpServer.tool() positional overloads — (name,cb), (name,desc,cb), (name,paramsSchema,cb), (name,desc,paramsSchema,cb), (name,desc,paramsSchema,annotations,cb), and the annotations-without-schema forms — register tools whose tools/list entry and tools/call result match an equivalent registerTool() registration.',
        deferred: 'removed in v2: the deprecated McpServer.tool() positional overloads were dropped; only registerTool() exists.'
    },

    // Resources

    'resources:annotations': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/resources#annotations',
        behavior:
            'Resources, resource templates, and resource contents may carry annotations {audience, priority, lastModified}; these round-trip from server registration to the client list/read result.'
    },
    'resources:capability:declared': {
        entryExclusions: [
            {
                arm: 'entryModern',
                reason: 'legacy-only-vocabulary',
                note: 'server/discover deliberately omits the listChanged capability flag this body asserts.'
            }
        ],
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/resources#capabilities',
        behavior:
            'A server with resource handlers advertises the resources capability, including the subscribe  sub-flag when a subscribe handler is registered.'
    },
    'resources:list-changed': {
        transports: STATEFUL_TRANSPORTS,
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/resources#list-changed-notification',
        behavior:
            "When the resource set changes, the server sends notifications/resources/list_changed and it reaches the client's handler.",
        removedInSpecVersion: '2026-07-28',
        supersededBy: 'resources:listen:list-changed',
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'resources:list:basic': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/resources#listing-resources',
        behavior:
            'resources/list returns the registered resources with uri, name, and the optional descriptive fields supplied by the server.'
    },
    'resources:list:pagination': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/resources#listing-resources',
        behavior: 'resources/list supports cursor pagination.'
    },
    'resources:read:blob': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/resources#reading-resources',
        behavior: 'resources/read returns binary contents base64-encoded in blob.'
    },
    'resources:read:template-vars': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/resources#resource-templates',
        behavior: 'Variables extracted from a templated resource URI reach the resource function as typed arguments.'
    },
    'typescript:resources:read:template-encoded-literal': {
        source: 'sdk',
        behavior:
            'A resource template with spaces or non-ASCII characters in a fixed URI segment serves URIs that spell them as written or percent-encoded.'
    },
    'typescript:resources:read:template-multi-variable': {
        source: 'sdk',
        behavior: 'Each variable of an {a,b} expression reaches the resource function, and trailing ones may be omitted.'
    },
    'resources:read:text': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/resources#reading-resources',
        behavior: 'resources/read returns text contents carrying uri, mimeType, and the text.'
    },
    'resources:read:unknown-uri': {
        source: 'https://modelcontextprotocol.io/specification/draft/server/resources#error-handling',
        behavior:
            'resources/read for an unknown URI returns JSON-RPC error -32602 (Invalid Params) with data.uri echoing the requested URI; clients also recognise -32002 from older peers. Servers do not return an empty contents array for a non-existent resource.'
    },
    'resources:subscribe:capability-required': {
        entryExclusions: [{ arm: 'entryModern', reason: 'method-not-in-modern-registry' }],
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/resources#capabilities',
        behavior: 'resources/subscribe to a server that did not advertise the subscribe capability is rejected with an error.'
    },
    'resources:subscribe:updated': {
        transports: STATEFUL_TRANSPORTS,
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/resources#subscriptions',
        behavior: 'After resources/subscribe, server changes to that URI send notifications/resources/updated.',
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'resources:templates:list': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/resources#resource-templates',
        behavior: 'resources/templates/list returns the registered templates with their uriTemplate and descriptive fields.'
    },
    'resources:templates:pagination': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/utilities/pagination#operations-supporting-pagination',
        behavior: 'resources/templates/list supports cursor pagination.'
    },
    'resources:unsubscribe:stops-updates': {
        transports: STATEFUL_TRANSPORTS,
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/resources#subscriptions',
        behavior: 'After resources/unsubscribe the server stops sending updated notifications for that URI.',
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },

    // Resources: SDK guarantees

    'mcpserver:resource:duplicate-name': {
        source: 'sdk',
        behavior: 'Registering a resource or template with a duplicate identifier is rejected at registration time.'
    },
    'mcpserver:resource:handle-update-remove': {
        transports: STATEFUL_TRANSPORTS,
        source: 'sdk',
        behavior: 'The handle from resource()/registerResource() can .update() and .remove(), triggering list_changed.',
        note: 'Under stateless hosting each request is served by a new server instance, so state set up earlier in the session cannot be observed.'
    },
    'mcpserver:resource:metadata-override': {
        source: 'sdk',
        behavior: 'Per-resource metadata from a template list callback overrides template-level metadata field-by-field.'
    },
    'typescript:mcpserver:resource:normalized-uri': {
        source: 'sdk',
        behavior:
            'A static resource whose URI changes under URL normalization is listed as registered and can be read by either spelling, ahead of a matching template.'
    },
    'mcpserver:resource:read-throws-surfaced': {
        source: 'sdk',
        behavior: 'A resource function that raises is surfaced to the caller as a JSON-RPC error response.'
    },
    'mcpserver:resource:template-list-callback': {
        source: 'sdk',
        behavior: 'A ResourceTemplate with a list callback contributes its expanded items to resources/list.'
    },
    'mcpserver:resource:legacy-overload': {
        source: 'sdk',
        behavior:
            'The deprecated McpServer.resource() overloads (fixed-URI and ResourceTemplate, with and without the optional metadata arg) register a resource that surfaces in resources/list and reads via resources/read identically to registerResource().',
        deferred: 'removed in v2: the deprecated McpServer.resource() overloads were dropped; only registerResource() exists.'
    },

    // Prompts

    'prompts:capability:declared': {
        entryExclusions: [
            {
                arm: 'entryModern',
                reason: 'legacy-only-vocabulary',
                note: 'server/discover deliberately omits the listChanged capability flag this body asserts.'
            }
        ],
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/prompts#capabilities',
        behavior: 'A server with a list_prompts handler advertises the prompts capability in its initialize result.'
    },
    'prompts:get:content:audio': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/prompts#audio-content',
        behavior: 'Prompt messages may contain audio content with base64 data and a mimeType.'
    },
    'prompts:get:content:embedded-resource': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/prompts#embedded-resources',
        behavior: 'Prompt messages may contain embedded resource content.'
    },
    'prompts:get:content:image': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/prompts#image-content',
        behavior: 'Prompt messages may contain image content.'
    },
    'prompts:get:missing-required-args': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/prompts#error-handling',
        behavior: 'prompts/get omitting a required argument returns JSON-RPC error -32602 (Invalid params).'
    },
    'prompts:get:no-args': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/prompts#getting-a-prompt',
        behavior: "prompts/get with no arguments returns the prompt's messages."
    },
    'prompts:get:omitted-args:all-optional': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/prompts#getting-a-prompt',
        behavior:
            "prompts/get that omits the arguments field entirely for a prompt whose declared arguments are all optional returns the prompt's messages."
    },
    'prompts:get:omitted-args:required': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/prompts#error-handling',
        behavior:
            'prompts/get that omits the arguments field entirely for a prompt with a required argument returns JSON-RPC error -32602 (Invalid params) naming that argument.'
    },
    'prompts:get:unknown-name': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/prompts#error-handling',
        behavior: 'prompts/get for an unknown prompt name returns JSON-RPC error -32602 (Invalid params).'
    },
    'prompts:get:with-args': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/prompts#getting-a-prompt',
        behavior: 'prompts/get delivers the supplied arguments to the prompt handler and returns its messages.'
    },
    'prompts:list-changed': {
        transports: STATEFUL_TRANSPORTS,
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/prompts#list-changed-notification',
        behavior: "When the prompt set changes, the server sends notifications/prompts/list_changed and it reaches the client's handler.",
        removedInSpecVersion: '2026-07-28',
        supersededBy: 'prompts:listen:list-changed',
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'prompts:list:basic': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/prompts#listing-prompts',
        behavior: 'prompts/list returns the registered prompts with name, description, and argument declarations.'
    },
    'prompts:list:pagination': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/prompts#listing-prompts',
        behavior: 'prompts/list supports cursor pagination.'
    },
    'prompts:get:multi-message': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/prompts#getting-a-prompt',
        behavior: 'A prompt can return multiple messages mixing user and assistant roles; order is preserved.'
    },

    // Prompts: SDK guarantees

    'mcpserver:prompt:args-validation': {
        source: 'sdk',
        behavior: "prompts/get arguments that fail the prompt's argument schema are rejected before the function runs."
    },
    'mcpserver:prompt:duplicate-name': {
        source: 'sdk',
        behavior: 'Registering a duplicate prompt name is rejected at registration time.'
    },
    'mcpserver:prompt:handle-update-remove': {
        transports: STATEFUL_TRANSPORTS,
        source: 'sdk',
        behavior: 'The handle from prompt()/registerPrompt() can .update() and .remove(), triggering list_changed.',
        note: 'Under stateless hosting each request is served by a new server instance, so state set up earlier in the session cannot be observed.'
    },
    'mcpserver:prompt:optional-args': {
        source: 'sdk',
        behavior: 'A prompt with optional arguments can be fetched without supplying them.'
    },
    'mcpserver:prompt:legacy-overload': {
        source: 'sdk',
        behavior:
            'McpServer.prompt() (deprecated positional overloads: name+cb, name+desc+cb, name+args+cb, name+desc+args+cb) registers a prompt that appears in prompts/list with the given description/arguments and is callable via prompts/get.',
        deferred: 'removed in v2: the deprecated McpServer.prompt() positional overloads were dropped; only registerPrompt() exists.'
    },

    // Completion

    'completion:capability:declared': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/utilities/completion#capabilities',
        behavior: 'A server with a completion handler advertises the completions capability in its initialize result.'
    },
    'completion:context-arguments': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/utilities/completion#requesting-completions',
        behavior: 'Previously-resolved argument values supplied in context.arguments reach the completion handler.'
    },
    'completion:error:invalid-ref': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/utilities/completion#error-handling',
        behavior:
            'completion/complete with a ref naming an unknown prompt or non-matching resource URI returns JSON-RPC error -32602 (Invalid params).'
    },
    'completion:prompt-arg': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/utilities/completion#reference-types',
        behavior: 'completion/complete with a ref/prompt returns suggested values for the named prompt argument.'
    },
    'completion:resource-template-arg': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/utilities/completion#reference-types',
        behavior: 'completion/complete with a ref/resource returns suggested values for a URI template variable.'
    },
    'completion:result-shape': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/utilities/completion#completion-results',
        behavior: 'The completion result carries values (at most 100), an optional total, and an optional hasMore flag.'
    },
    'completion:complete:not-supported': {
        entryExclusions: [{ arm: 'entryModern', reason: 'modern-error-surface' }],
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/utilities/completion#capabilities',
        behavior:
            'A server with no completion handler does not advertise the completions capability and rejects completion/complete with METHOD_NOT_FOUND.'
    },
    'mcpserver:completion:capability-auto': {
        source: 'sdk',
        behavior:
            'MCPServer advertises the completions capability when at least one completion source is registered, and omits it otherwise.'
    },

    // Logging

    'logging:capability:declared': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/utilities/logging#capabilities',
        behavior: 'A server that emits log message notifications declares the logging capability in its initialize result.'
    },
    'logging:message:fields': {
        entryExclusions: [
            {
                arm: 'entryModern',
                reason: 'method-not-in-modern-registry',
                note: 'The body scaffolds the exchange with logging/setLevel, which the 2026-07-28 registry deletes; notifications/message itself is still modern vocabulary.'
            }
        ],
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/utilities/logging#log-message-notifications',
        behavior:
            "A log message sent by a server handler is delivered to the client's logging callback with its severity level, logger name, and data."
    },
    'logging:message:filtered': {
        transports: STATEFUL_TRANSPORTS,
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/utilities/logging#setting-log-level',
        behavior: 'After logging/setLevel, log messages below the configured level are not sent.',
        note: 'Under stateless hosting each request is served by a new server instance, so state set up earlier in the session cannot be observed.'
    },
    'logging:set-level': {
        transports: STATEFUL_TRANSPORTS,
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/utilities/logging#setting-log-level',
        behavior: 'logging/setLevel sets the minimum level for notifications/message.',
        note: 'Under stateless hosting each request is served by a new server instance, so state set up earlier in the session cannot be observed.'
    },
    'logging:set-level:invalid-level': {
        entryExclusions: [{ arm: 'entryModern', reason: 'method-not-in-modern-registry' }],
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/utilities/logging#error-handling',
        behavior: 'logging/setLevel with an invalid level value returns JSON-RPC error -32602 (Invalid params).'
    },
    'logging:out-of-band:basic': {
        transports: STATEFUL_TRANSPORTS,
        source: 'sdk',
        behavior:
            'McpServer.sendLoggingMessage() called outside any request handler delivers the notifications/message to a connected client over the standalone notification stream.',
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'logging:message:all-levels': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/utilities/logging#log-levels',
        behavior: 'All eight RFC 5424 severity levels are deliverable as log message notifications.',
        transports: ['inMemory', 'stdio', 'streamableHttp'],
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },

    // Sampling

    'sampling:capability:declare': {
        transports: STATEFUL_TRANSPORTS,
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/client/sampling#capabilities',
        behavior: 'A client that handles sampling requests advertises the sampling capability in its initialize request.',
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'sampling:create:basic': {
        transports: STATEFUL_TRANSPORTS,
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/client/sampling#creating-messages',
        behavior:
            "A sampling/createMessage request from a server handler is answered by the client's sampling callback, and the callback's result (role, content, model, stopReason) is returned to the handler.",
        removedInSpecVersion: '2026-07-28',
        supersededBy: 'sampling:mrtr:create:basic',
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'sampling:create:include-context': {
        transports: STATEFUL_TRANSPORTS,
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/client/sampling#capabilities',
        behavior: 'The includeContext value supplied by the server reaches the client callback intact.',
        removedInSpecVersion: '2026-07-28',
        supersededBy: 'sampling:mrtr:create:include-context',
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'sampling:create:model-preferences': {
        transports: STATEFUL_TRANSPORTS,
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/client/sampling#model-preferences',
        behavior:
            'The model preferences supplied by the server (hints and the cost, speed, and intelligence priorities) reach the client callback intact.',
        removedInSpecVersion: '2026-07-28',
        supersededBy: 'sampling:mrtr:create:model-preferences',
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'sampling:create:system-prompt': {
        transports: STATEFUL_TRANSPORTS,
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/client/sampling#creating-messages',
        behavior: 'The system prompt supplied by the server reaches the client callback intact.',
        removedInSpecVersion: '2026-07-28',
        supersededBy: 'sampling:mrtr:create:system-prompt',
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'sampling:create:tools': {
        transports: STATEFUL_TRANSPORTS,
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/client/sampling#tools-in-sampling',
        behavior:
            'A sampling request carrying tools and toolChoice reaches the client, and a tool_use response with a toolUse stop reason returns to the requesting handler.',
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'sampling:error:user-rejected': {
        transports: STATEFUL_TRANSPORTS,
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/client/sampling#error-handling',
        behavior:
            "A sampling request the user rejects is answered with a JSON-RPC error (the spec's code for this case is -1, 'User rejected sampling request'), surfaced to the requesting handler as an MCPError.",
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'sampling:message:content-cardinality': {
        transports: STATEFUL_TRANSPORTS,
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/client/sampling',
        behavior: "A sampling message's content may be a single block or an array of blocks.",
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'sampling:result:no-tools-single-content': {
        transports: STATEFUL_TRANSPORTS,
        source: 'sdk',
        behavior: 'When the request carries no tools, a sampling callback result whose content is an array is rejected by the client.',
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'sampling:result:with-tools-array-content': {
        transports: STATEFUL_TRANSPORTS,
        source: 'sdk',
        behavior:
            'When the request includes tools, the client accepts a callback result whose content is an array including tool_use blocks.',
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'sampling:tool-result:no-mixed-content': {
        transports: STATEFUL_TRANSPORTS,
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/client/sampling#tool-result-messages',
        behavior:
            'A user SamplingMessage containing tool_result content MUST contain only tool_result blocks; mixing with text/image/audio is rejected by the client with -32602 Invalid params.',
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'sampling:tool-use:result-balance': {
        transports: STATEFUL_TRANSPORTS,
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/client/sampling#tool-use-and-result-balance',
        behavior:
            'In a sampling/createMessage request, every assistant tool_use block in messages MUST be matched by a tool_result with the same toolUseId in the immediately-following user message; an unmatched tool_use is rejected with -32602 Invalid params.',
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.',
        knownFailures: [
            {
                note: 'changed in v2: mismatched toolUseId pairs are now rejected, but an assistant tool_use in the final message with no following user message is still accepted.'
            }
        ]
    },
    'sampling:tools:server-gated-by-capability': {
        transports: STATEFUL_TRANSPORTS,
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/client/sampling#tools-in-sampling',
        behavior:
            'A tool-enabled sampling request to a client that did not declare sampling.tools is rejected by the server before anything reaches the wire (the SDK surfaces this as an Invalid params error).',
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'sampling:create:image-content': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/client/sampling#image-content',
        behavior:
            'sampling/createMessage round-trips image content: base64 data and mimeType survive from the server request to the client callback and back in the result.',
        transports: ['inMemory', 'stdio', 'streamableHttp'],
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'sampling:create:audio-content': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/client/sampling#audio-content',
        behavior:
            'sampling/createMessage round-trips audio content: base64 data and mimeType survive from the server request to the client callback and back in the result.',
        transports: ['inMemory', 'stdio', 'streamableHttp'],
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'sampling:context:server-gated-by-capability': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/client/sampling#capabilities',
        behavior:
            'The server does not use includeContext values thisServer or allServers unless the client declared the sampling.context capability.',
        transports: ['inMemory', 'stdio', 'streamableHttp'],
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.',
        knownFailures: [
            {
                note: "Server.createMessage (src/server/index.ts ~line 497) only gates tools/toolChoice on clientCapabilities.sampling.tools; there is no check of clientCapabilities.sampling.context for includeContext 'thisServer'/'allServers', so the request reaches the client callback instead of being refused."
            }
        ]
    },
    'sampling:create:not-supported': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/client/sampling#capabilities',
        behavior: 'The server refuses to send sampling/createMessage to a client that did not declare the sampling capability.',
        transports: ['inMemory', 'stdio', 'streamableHttp'],
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },

    // Elicitation

    'elicitation:capability:empty-is-form': {
        transports: STATEFUL_TRANSPORTS,
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation#capabilities',
        behavior: 'A client advertising an empty elicitation capability accepts form-mode elicitation requests.',
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'elicitation:capability:mode-mismatch': {
        transports: STATEFUL_TRANSPORTS,
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation#error-handling',
        behavior: 'The client answers elicitation requests for a mode it did not advertise with JSON-RPC error -32602 (Invalid params).',
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'elicitation:capability:server-respects-mode': {
        transports: STATEFUL_TRANSPORTS,
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation#capabilities',
        behavior: 'The server refuses to send an elicitation request with a mode the connected client did not declare in its capabilities.',
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'elicitation:form:action:accept': {
        transports: STATEFUL_TRANSPORTS,
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation#response-actions',
        behavior: "A form-mode elicitation answered with action 'accept' returns the user's content to the requesting handler.",
        removedInSpecVersion: '2026-07-28',
        supersededBy: 'elicitation:mrtr:form:basic',
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'elicitation:form:action:cancel': {
        transports: STATEFUL_TRANSPORTS,
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation#response-actions',
        behavior: "A form-mode elicitation answered with action 'cancel' returns no content to the handler.",
        removedInSpecVersion: '2026-07-28',
        supersededBy: 'elicitation:mrtr:form:action:cancel',
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'elicitation:form:action:decline': {
        transports: STATEFUL_TRANSPORTS,
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation#response-actions',
        behavior: "A form-mode elicitation answered with action 'decline' returns no content to the handler.",
        removedInSpecVersion: '2026-07-28',
        supersededBy: 'elicitation:mrtr:form:action:decline',
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'elicitation:form:basic': {
        transports: STATEFUL_TRANSPORTS,
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation#form-mode-elicitation-requests',
        behavior:
            'A form-mode elicitation delivers the message and requested schema to the client callback exactly as the server sent them.',
        removedInSpecVersion: '2026-07-28',
        supersededBy: 'elicitation:mrtr:form:basic',
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'elicitation:form:defaults': {
        transports: STATEFUL_TRANSPORTS,
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation#requested-schema',
        behavior: 'When client advertises elicitation.form.applyDefaults, schema default values are filled into the result content.',
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'elicitation:form:mode-omitted-default': {
        transports: STATEFUL_TRANSPORTS,
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation#elicitation-requests',
        behavior: 'An elicitation request with no mode field is treated as form mode by the client.',
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'elicitation:form:schema:enum-variants': {
        transports: STATEFUL_TRANSPORTS,
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation#requested-schema',
        behavior: 'Requested-schema enum fields (including titled and multi-select variants) reach the client callback as sent.',
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'elicitation:form:schema:primitives': {
        transports: STATEFUL_TRANSPORTS,
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation#requested-schema',
        behavior: 'Requested-schema fields may be string (with format), number or integer, or boolean.',
        removedInSpecVersion: '2026-07-28',
        supersededBy: 'elicitation:mrtr:form:schema:primitives',
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'elicitation:url:action:accept-no-content': {
        transports: STATEFUL_TRANSPORTS,
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation#response-actions',
        behavior:
            'A URL-mode elicitation delivers the message, URL, and elicitationId to the client; an accept response carries no content (accept means the user agreed to visit the URL, not that the interaction completed).',
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'elicitation:url:basic': {
        transports: STATEFUL_TRANSPORTS,
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation#url-mode-elicitation-requests',
        behavior: 'A url-mode elicitation delivers the elicitation id and URL to the client callback exactly as the server sent them.',
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'elicitation:url:complete-notification': {
        transports: STATEFUL_TRANSPORTS,
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation#completion-notifications-for-url-mode-elicitation',
        behavior:
            'An elicitation/complete notification sent by the server after an out-of-band elicitation finishes reaches the client carrying the elicitationId.',
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'elicitation:url:complete-unknown-ignored': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation#completion-notifications-for-url-mode-elicitation',
        behavior:
            'The client ignores an elicitation/complete notification referencing an unknown or already-completed elicitationId without error.',
        removedInSpecVersion: '2026-07-28',
        note: 'Retired on the 2026-07-28 era: notifications/elicitation/complete is removed from the draft schema (spec PR #2891), so there is no notification for the modern client to ignore.'
    },
    'elicitation:url:required-error': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation#url-elicitation-required-error',
        behavior:
            'A handler that cannot proceed without a URL elicitation rejects the request with error -32042, carrying the pending elicitations in the error data.',
        removedInSpecVersion: '2026-07-28',
        supersededBy: 'typescript:mrtr:url-elicitation:no-32042-on-2026',
        note: 'The body asserts the legacy -32042 error surface; on the 2026-07-28 era URL elicitation rides multi round-trip results instead (the supersedes link names that surface).'
    },
    'elicitation:form:response-validation': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation#form-mode-security',
        behavior:
            'Accepted form-mode content is validated against the requested schema: the client validates the response before sending and the server validates the content it receives.',
        transports: ['inMemory', 'stdio', 'streamableHttp'],
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'elicitation:capability:not-declared': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation#error-handling',
        behavior:
            'The server refuses to send elicitation/create (form or URL mode) to a client that did not declare the elicitation capability.',
        transports: ['inMemory', 'stdio', 'streamableHttp'],
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'elicitation:url:action:cancel': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation#response-actions',
        behavior: "A URL-mode elicitation answered with action 'cancel' returns no content to the handler.",
        transports: ['inMemory', 'stdio', 'streamableHttp'],
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'elicitation:url:action:decline': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation#response-actions',
        behavior: "A URL-mode elicitation answered with action 'decline' returns no content to the handler.",
        transports: ['inMemory', 'stdio', 'streamableHttp'],
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'elicitation:form:schema:restricted-subset': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation#requested-schema',
        behavior:
            'Form-mode requested schemas are flat objects with primitive-typed properties only; nested structures and arrays of objects are not used.',
        transports: ['inMemory', 'stdio', 'streamableHttp'],
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },

    // Roots

    'roots:list-changed': {
        transports: STATEFUL_TRANSPORTS,
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/client/roots#root-list-changes',
        behavior: "A roots/list_changed notification sent by the client is delivered to the server's handler.",
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'roots:list:basic': {
        transports: STATEFUL_TRANSPORTS,
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/client/roots#listing-roots',
        behavior:
            "A roots/list request from a server handler is answered by the client's roots callback, and the returned roots (uri, name) reach the handler.",
        removedInSpecVersion: '2026-07-28',
        supersededBy: 'roots:mrtr:list:basic',
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'roots:list:client-error': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/client/roots#error-handling',
        behavior: 'A roots callback that answers with an error surfaces to the requesting handler as an MCPError.',
        transports: ['inMemory', 'stdio', 'streamableHttp'],
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'roots:list:not-supported': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/client/roots#error-handling',
        behavior: 'A roots/list request to a client that did not declare the roots capability is answered with -32601 Method not found.',
        transports: ['inMemory', 'stdio', 'streamableHttp'],
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'roots:list:empty': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/client/roots#listing-roots',
        behavior: 'An empty roots list is a valid response and reaches the handler as such.',
        transports: ['inMemory', 'stdio', 'streamableHttp'],
        removedInSpecVersion: '2026-07-28',
        supersededBy: 'roots:mrtr:list:empty',
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },

    // list_changed & dynamic registration

    'client:list-changed:auto-refresh': {
        transports: STATEFUL_TRANSPORTS,
        source: 'sdk',
        behavior:
            'A client configured to react to list_changed notifications automatically re-fetches the corresponding list and delivers the fresh result to its callback.',
        removedInSpecVersion: '2026-07-28',
        supersededBy: 'client:listen:auto-refresh',
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'client:list-changed:capability-gated': {
        transports: STATEFUL_TRANSPORTS,
        source: 'sdk',
        behavior: 'The client does not activate list-changed handling for a kind the server did not advertise with listChanged true.',
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'client:list-changed:signal-only': {
        transports: STATEFUL_TRANSPORTS,
        source: 'sdk',
        behavior: 'A client configured for signal-only list-changed handling is notified without auto-refreshing.',
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'mcpserver:handle:enable-disable': {
        transports: STATEFUL_TRANSPORTS,
        source: 'sdk',
        behavior:
            'handle.disable() removes the item from list results and calling/reading it errors; handle.enable() restores it; each transition emits list_changed.',
        note: 'Under stateless hosting each request is served by a new server instance, so state set up earlier in the session cannot be observed.'
    },
    'mcpserver:list-changed:debounce': {
        transports: STATEFUL_TRANSPORTS,
        source: 'sdk',
        behavior: 'Bursts of registration changes on MCPServer are debounced into one list_changed notification per kind.',
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'mcpserver:register:post-connect': {
        transports: STATEFUL_TRANSPORTS,
        source: 'sdk',
        behavior:
            'A tool, resource, or prompt registered or removed after the client connected appears in (or disappears from) the corresponding list results, and the change is announced with a list_changed notification.',
        note: 'Under stateless hosting each request is served by a new server instance, so state set up earlier in the session cannot be observed.'
    },

    // Pagination

    'pagination:invalid-cursor': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/utilities/pagination#error-handling',
        behavior: 'A list request with an invalid cursor returns JSON-RPC error -32602 (Invalid params).',
        knownFailures: [
            {
                note: 'McpServer does not implement automatic pagination — handlers receive the cursor but the high-level API ignores invalid cursors instead of returning -32602.'
            }
        ]
    },
    'pagination:client:cursor-handling': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/utilities/pagination#implementation-guidelines',
        behavior:
            'The client treats cursors as opaque tokens — it does not parse, modify, or persist them — and does not assume a fixed page size.'
    },

    'protocol:meta:request-to-handler': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic#_meta',
        behavior: "_meta sent in a request's params by the client is delivered intact to the server-side request handler."
    },
    'protocol:meta:trace-context-otel': {
        source: 'https://modelcontextprotocol.io/community/seps/414-request-meta',
        behavior:
            "With an OpenTelemetry SDK registered and openTelemetry: true on both sides, a client's tools/call span carries its W3C trace context to the server in params._meta, the server's span for the call is its child, and the tool handler runs with the server span active."
    },
    'protocol:meta:result-to-client': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic#_meta',
        behavior:
            "_meta returned in a handler's result is delivered intact to the requesting client. On a 2026-07-28 connection the delivered _meta additionally carries the SDK-stamped io.modelcontextprotocol/serverInfo key (spec PR #3002: servers SHOULD identify themselves on every response); on 2025-era connections nothing is ever added."
    },
    'protocol:meta:server-identity': {
        source: 'https://modelcontextprotocol.io/specification/draft/server/discover',
        behavior:
            "On the 2026-07-28 revision the server identifies itself via _meta['io.modelcontextprotocol/serverInfo'] on its responses (spec PR #3002), and the client resolves getServerVersion() from the discover result's _meta.",
        transports: ['entryModern'],
        addedInSpecVersion: '2026-07-28',
        note: 'entryModern is the only arm that negotiates a real 2026-07-28 connection (the other arms run the legacy handshake), and the body also POSTs a raw discover via wired.fetch to assert the wire-level _meta stamp.'
    },
    'protocol:envelope:client-info-optional': {
        source: 'https://modelcontextprotocol.io/specification/draft/basic#meta',
        behavior:
            'A 2026-07-28 request whose per-request _meta envelope omits io.modelcontextprotocol/clientInfo is served normally — clientInfo is a SHOULD (spec PR #3002), never a validation requirement.',
        transports: ['entryModern'],
        addedInSpecVersion: '2026-07-28',
        note: "The wired SDK client always sends clientInfo (the spec SHOULD), so the omission can only be put on the wire as a raw POST through wired.fetch — which needs the entry arm's in-process endpoint."
    },
    'protocol:request-id:unique': {
        entryExclusions: [{ arm: 'entryModern', reason: 'method-not-in-modern-registry' }],
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic#requests',
        behavior:
            'Every request sent on a session carries a unique, non-null string or integer id; ids are never reused within the session.'
    },
    'protocol:notifications:no-response': {
        entryExclusions: [{ arm: 'entryModern', reason: 'method-not-in-modern-registry' }],
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic#notifications',
        behavior:
            'Notifications are never answered: every message the server delivers is either the response to a request the client sent or a notification carrying no id.'
    },
    'protocol:progress:monotonic': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/progress#behavior-requirements',
        behavior: 'The progress value increases with each notification for a given token, even when the total is unknown.',
        knownFailures: [
            {
                note: 'Neither the sender path (Protocol.notification via extra.sendNotification) nor the receiver (_onprogress, src/shared/protocol.ts:856-883, which just calls handler(params)) enforces the spec MUST that progress increases per token, so a non-increasing value emitted by the handler is forwarded to the client callback unchanged.'
            }
        ]
    },
    'protocol:progress:stops-after-completion': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/progress#behavior-requirements',
        behavior: 'Progress notifications for a token stop once the associated request completes.',
        transports: ['inMemory', 'stdio', 'streamableHttp'],
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.',
        knownFailures: [
            {
                note: 'The server-side send path (server.notification / Protocol.notification) does not check whether the request associated with a progressToken has already completed, so a post-completion progress notification is still sent and reaches the client wire (the client merely drops it via the unknown-token onerror path in _onprogress, src/shared/protocol.ts:860-863).'
            }
        ]
    },
    'protocol:cancel:in-flight': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/cancellation#behavior-requirements',
        behavior:
            'A cancellation notification for an in-flight request stops the server-side handler, and the receiver does not send a response for the cancelled request.',
        transports: ['inMemory', 'stdio', 'streamableHttp'],
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'protocol:progress:client-to-server': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/progress#progress-flow',
        behavior: "A progress notification sent by the client is delivered to the server's progress handler.",
        transports: ['inMemory', 'stdio', 'streamableHttp'],
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },

    // McpServer reach-through (SDK)

    'mcpserver:reach-through:set-request-handler': {
        transports: STATEFUL_TRANSPORTS,
        source: 'sdk',
        behavior:
            'mcpServer.server is public: .server.setRequestHandler(Schema, fn) installs a low-level handler alongside high-level registrations. A handler for a method McpServer has not auto-wired (e.g. resources/list with no registerResource) is reachable by clients; if set before the first registerX of that kind, registerX throws via assertCanSetRequestHandler.',
        note: 'Under stateless hosting each request is served by a new server instance, so state set up earlier in the session cannot be observed.'
    },

    // Validation (SDK)

    'validation:cfworker-provider': {
        source: 'sdk',
        behavior:
            'Passing jsonSchemaValidator: new CfWorkerJsonSchemaValidator() to the Client produces the same accept/reject outcomes as the default Ajv provider for client-side tool outputSchema validation.'
    },
    'validation:pluggable-provider': {
        source: 'sdk',
        behavior:
            'ClientOptions.jsonSchemaValidator swaps the JSON Schema validator implementation: the configured provider is the one consulted for client-side tool outputSchema validation and its verdicts are honored.'
    },

    // Hosting: session lifecycle

    'hosting:session:cors-expose': {
        source: 'sdk',
        behavior: 'CORS configuration exposes the Mcp-Session-Id header so browser clients can read it.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting layer and session management; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'hosting:session:create': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#session-management',
        behavior: 'An initialize POST without a session id creates a session and returns Mcp-Session-Id in the response headers.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting layer and session management; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'hosting:session:delete': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#session-management',
        behavior: 'DELETE with a valid Mcp-Session-Id terminates the session.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting layer and session management; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'hosting:session:id-charset': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#session-management',
        behavior: 'Generated Mcp-Session-Id values contain only visible ASCII characters.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting layer and session management; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'hosting:session:isolation': {
        source: 'sdk',
        behavior: 'Each session gets its own server instance; closing one session does not affect others.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting layer and session management; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'hosting:session:missing-id': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#session-management',
        behavior: 'A non-initialize POST without Mcp-Session-Id in stateful mode returns 400.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting layer and session management; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'hosting:session:reinitialize': {
        source: 'sdk',
        behavior: 'A second initialize on an already-initialized session transport is rejected.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting layer and session management; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'hosting:session:reuse': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#session-management',
        behavior: "A POST carrying a valid Mcp-Session-Id routes to that session's transport with state preserved.",
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting layer and session management; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'hosting:session:unknown-id': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#session-management',
        behavior: 'A POST, GET, or DELETE with an unknown Mcp-Session-Id returns 404.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting layer and session management; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.',
        knownFailures: [
            {
                note: "The SDK's documented hosting pattern rejects unknown session ids with 400 at the app level (see src/examples servers); the transport's own validateSession 404 is never reached, while the spec requires 404."
            }
        ]
    },
    'hosting:stateless:concurrent-clients': {
        source: 'sdk',
        behavior: 'Multiple independent clients can connect to a stateless server concurrently.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting layer and stateless mode; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'hosting:stateless:no-reuse': {
        source: 'sdk',
        behavior: 'A stateless per-request transport cannot be reused for a second request.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting layer and stateless mode; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'hosting:stateless:no-session-id': {
        source: 'sdk',
        behavior: 'In stateless mode no Mcp-Session-Id is emitted and no session validation is performed.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting layer and stateless mode; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'hosting:session:delete-cancels-inflight': {
        source: 'sdk',
        behavior:
            "DELETE on a session aborts every in-flight request handler's RequestHandlerExtra.signal; their POST-initiated SSE streams close without a JSON-RPC response being written.",
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting layer and session management; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'hosting:stateless:get-delete-405': {
        source: 'sdk',
        behavior:
            'In stateless mode (sessionIdGenerator: undefined), GET (standalone SSE) and DELETE on /mcp return 405 Method Not Allowed — there is no session to stream to or terminate.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting layer and stateless mode; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.',
        knownFailures: [
            {
                note: 'webStandardStreamableHttp.ts:833-836: validateSession() returns undefined in stateless mode, so GET opens an SSE stream and DELETE succeeds with 200 instead of 405.'
            }
        ]
    },
    'hosting:stateless:progress-in-post-stream': {
        source: 'sdk',
        behavior:
            "In stateless mode (sessionIdGenerator: undefined), notifications/progress emitted by a tool handler via sendNotification are delivered on the POST-initiated SSE stream and reach the client's onprogress before the result resolves.",
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting layer and stateless mode; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'transport:streamable-http:stateless-restrictions': {
        source: 'sdk',
        behavior:
            'A handler that attempts a server-initiated request in stateless mode fails with an error result, because there is no session to call back through.',
        transports: ['streamableHttpStateless'],
        note: 'The exercised behavior depends on stateless hosting; the test runs as streamableHttpStateless to test the specific stateless condition.',
        knownFailures: [
            {
                note: 'Under stateless hosting a server-to-client request (e.g. sampling/createMessage) with no GET stream and no relatedRequestId is silently dropped by send(), so the tool call hangs instead of failing fast with an error result.'
            }
        ]
    },

    // Hosting: auth

    'hosting:auth:as-router': {
        source: 'sdk',
        behavior:
            'The authorization-server routes expose the authorize, token, and registration endpoints (and revocation when supported).',
        transports: ['streamableHttp'],
        note: 'These exercise the HTTP hosting/auth layer (mostly over real Express); the matrix transport arg is ignored, so they run as a single streamableHttp-labelled cell to avoid duplicate runs.',
        deferred:
            'removed in v2: the bundled OAuth authorization server (mcpAuthRouter, OAuthServerProvider) is no longer part of the SDK; only requireBearerAuth, mcpAuthMetadataRouter and hostHeaderValidation remain.'
    },
    'hosting:auth:aud-validation': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization#access-token-usage',
        behavior: 'The resource server validates that the token audience matches its resource identifier.',
        transports: ['streamableHttp'],
        note: 'These exercise the HTTP hosting/auth layer (mostly over real Express); the matrix transport arg is ignored, so they run as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'hosting:auth:authinfo-propagates': {
        source: 'sdk',
        behavior: "A valid token's auth info is exposed to request handlers.",
        transports: ['streamableHttp'],
        note: 'These exercise the HTTP hosting/auth layer (mostly over real Express); the matrix transport arg is ignored, so they run as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'hosting:auth:expired-401': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization#token-handling',
        behavior: 'An expired token returns 401 invalid_token.',
        transports: ['streamableHttp'],
        note: 'These exercise the HTTP hosting/auth layer (mostly over real Express); the matrix transport arg is ignored, so they run as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'hosting:auth:invalid-401': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization#token-handling',
        behavior: 'A malformed bearer token or token-verification failure returns 401 with WWW-Authenticate.',
        transports: ['streamableHttp'],
        note: 'These exercise the HTTP hosting/auth layer (mostly over real Express); the matrix transport arg is ignored, so they run as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'hosting:auth:metadata-endpoints': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization#authorization-server-location',
        behavior:
            'The MCP server publishes protected-resource metadata at its well-known endpoint, and the authorization server (which the SDK can also host) publishes authorization-server metadata at its own.',
        transports: ['streamableHttp'],
        note: 'These exercise the HTTP hosting/auth layer (mostly over real Express); the matrix transport arg is ignored, so they run as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'hosting:auth:missing-401': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization#error-handling',
        behavior:
            "A request without an Authorization header is rejected with 401; the WWW-Authenticate header carries resource_metadata (one of the spec's two permitted discovery mechanisms).",
        transports: ['streamableHttp'],
        note: 'These exercise the HTTP hosting/auth layer (mostly over real Express); the matrix transport arg is ignored, so they run as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'hosting:auth:prm:authorization-servers-field': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization#authorization-server-location',
        behavior: 'The protected-resource metadata document includes an authorization_servers array with at least one entry.',
        transports: ['streamableHttp'],
        note: 'These exercise the HTTP hosting/auth layer (mostly over real Express); the matrix transport arg is ignored, so they run as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'hosting:auth:scope-403': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization#runtime-insufficient-scope-errors',
        behavior:
            'A token lacking a required scope returns 403 with WWW-Authenticate carrying insufficient_scope, the required scope, and resource_metadata.',
        transports: ['streamableHttp'],
        note: 'These exercise the HTTP hosting/auth layer (mostly over real Express); the matrix transport arg is ignored, so they run as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'hosting:auth:proxy-provider': {
        source: 'sdk',
        behavior:
            'ProxyOAuthServerProvider plugged into mcpAuthRouter mounts the /authorize, /token, and /revoke endpoints and serves them.',
        transports: ['streamableHttp'],
        note: 'These exercise the HTTP hosting/auth layer (mostly over real Express); the matrix transport arg is ignored, so they run as a single streamableHttp-labelled cell to avoid duplicate runs. Asserting that requests are forwarded to the configured upstream AS endpoints is post-ship backlog.',
        deferred:
            'removed in v2: ProxyOAuthServerProvider and mcpAuthRouter are no longer part of the SDK, so there is no public API to mount proxied authorization-server endpoints.'
    },

    // Hosting: resumability

    'typescript:hosting:resume:bad-event-id': {
        source: 'sdk',
        behavior: 'Last-Event-ID that cannot be mapped to a stream returns 400; replay failure returns 500.',
        transports: ['streamableHttp'],
        note: 'Resumability requires a per-session transport with an EventStore and a standalone GET stream; stateless hosting has neither.'
    },
    'hosting:resume:buffered-replay': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#resumability-and-redelivery',
        behavior: 'Notifications emitted while no client is connected are replayed in order on reconnect.',
        transports: ['streamableHttp'],
        note: 'Resumability requires a per-session transport with an EventStore and a standalone GET stream; stateless hosting has neither.'
    },
    'hosting:resume:close-stream': {
        source: 'sdk',
        behavior: 'Handlers can close an SSE stream cleanly when an event store is configured.',
        transports: ['streamableHttp'],
        note: 'Resumability requires a per-session transport with an EventStore and a standalone GET stream; stateless hosting has neither.'
    },
    'hosting:resume:event-ids': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#resumability-and-redelivery',
        behavior: 'With an event store configured, every SSE event carries an id field.',
        transports: ['streamableHttp'],
        note: 'Resumability requires a per-session transport with an EventStore and a standalone GET stream; stateless hosting has neither.'
    },
    'hosting:resume:priming': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#sending-messages-to-the-server',
        behavior: 'With eventStore + new protocol, POST SSE streams begin with a priming event carrying the configured retry: interval.',
        transports: ['streamableHttp'],
        note: 'Resumability requires a per-session transport with an EventStore and a standalone GET stream; stateless hosting has neither.'
    },
    'hosting:resume:replay': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#resumability-and-redelivery',
        behavior: 'GET with Last-Event-ID replays stored events for that stream after the given id.',
        transports: ['streamableHttp'],
        note: 'Resumability requires a per-session transport with an EventStore and a standalone GET stream; stateless hosting has neither.'
    },
    'hosting:resume:stream-scoped': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#resumability-and-redelivery',
        behavior: 'Replay via Last-Event-ID returns only messages from the stream that event id belongs to.',
        transports: ['streamableHttp'],
        note: 'Resumability requires a per-session transport with an EventStore and a standalone GET stream; stateless hosting has neither.'
    },

    // Hosting: HTTP semantics

    'hosting:http:accept-406': {
        source: 'sdk',
        behavior: 'A request whose Accept header does not allow the response representation returns 406.',
        transports: ['streamableHttp'],
        note: 'These test the per-session host layer (via hostPerSession helper); stateless transport tests use hostStateless which has different request routing.'
    },
    'hosting:http:batch': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#sending-messages-to-the-server',
        behavior:
            'POST body is a single JSON-RPC message; batched arrays are accepted only as an SDK back-compat affordance for pre-2025-06-18 clients (spec forbids batches).',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting layer; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'hosting:http:content-type-415': {
        source: 'sdk',
        behavior: 'A POST with a Content-Type other than application/json returns 415.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting layer; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'hosting:http:disconnect-not-cancel': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#sending-messages-to-the-server',
        behavior:
            'A client connection drop during an in-flight request does not cancel the server-side handler; the request continues and its result remains retrievable.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting layer; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'hosting:http:dns-rebinding': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#security-warning',
        behavior: 'With DNS-rebinding protection enabled, disallowed Host/Origin returns 403; missing Origin is accepted.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting layer; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'hosting:http:json-response-mode': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#sending-messages-to-the-server',
        behavior: 'With JSON response mode enabled, POST returns application/json instead of SSE.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting layer; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'hosting:http:method-405': {
        source: 'sdk',
        behavior: 'An unsupported HTTP method on the MCP endpoint returns 405.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting layer; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'hosting:http:no-broadcast': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#multiple-connections',
        behavior:
            'When multiple SSE streams are open for a session, each server-originated message is sent on exactly one stream, never duplicated.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting layer; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'hosting:http:notifications-202': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#sending-messages-to-the-server',
        behavior: 'A POST containing only notifications or responses returns 202 with no body.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting layer; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'hosting:http:onerror': {
        source: 'sdk',
        behavior: 'Transport-level rejections are reported through an error callback on the server transport.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting layer; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'hosting:http:parse-error-400': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#sending-messages-to-the-server',
        behavior:
            'A POST body that is not valid JSON or not a valid JSON-RPC message is rejected with HTTP 400; the body may carry a JSON-RPC error response (the SDK sends a Parse error body).',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting layer; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'hosting:http:protocol-version-400': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#protocol-version-header',
        behavior: 'An invalid or unsupported MCP-Protocol-Version header returns 400 Bad Request.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting layer; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'hosting:http:response-same-connection': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#sending-messages-to-the-server',
        behavior:
            "A response is delivered on the SSE stream opened by the POST that carried its request (or that stream's resumed continuation), not on an unrelated stream.",
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting layer; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'hosting:http:second-sse-rejected': {
        source: 'sdk',
        behavior: 'A second concurrent standalone GET SSE stream on the same session is rejected.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting layer; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'hosting:http:sse-close-after-response': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#sending-messages-to-the-server',
        behavior: 'The server terminates a POST-initiated SSE stream after writing the JSON-RPC response.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting layer; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'hosting:http:standalone-sse': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#listening-for-messages-from-the-server',
        behavior: 'GET opens a standalone SSE stream that receives server-initiated messages.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting layer; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'hosting:http:standalone-sse-no-response': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#listening-for-messages-from-the-server',
        behavior:
            'The standalone GET SSE stream carries server requests and notifications but never a JSON-RPC response, except when resuming a prior request stream.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting layer; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'hosting:express-app-helper': {
        transports: ['streamableHttp'],
        source: 'sdk',
        behavior:
            'createMcpExpressApp() returns an Express app with JSON body parsing and localhost host-header validation pre-applied: an MCP endpoint mounted on it serves an initialize POST over real HTTP from 127.0.0.1 and rejects a spoofed Host header with 403.',
        note: 'This exercises the Express hosting layer; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'hosting:http:host-validation-middleware': {
        transports: ['streamableHttp'],
        source: 'sdk',
        behavior:
            "hostHeaderValidation()/localhostHostValidation() Express middleware reject requests whose Host header is missing or not in the allow-list with 403 (port-agnostic), independent of the transport's enableDnsRebindingProtection.",
        note: 'This exercises the Express hosting layer; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'hosting:http:send-no-listener-noop': {
        source: 'sdk',
        behavior:
            'A server-initiated notification sent on a stateful session with no open standalone GET SSE stream does not throw; it is silently dropped (or stored for replay when an eventStore is configured).',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting layer; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'hosting:auth:as:redirect-uri-scheme': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization#communication-security',
        behavior: 'The bundled registration endpoint accepts only redirect URIs that use HTTPS or target a loopback host.',
        transports: ['streamableHttp'],
        note: 'These exercise the HTTP hosting/auth layer (mostly over real Express); the matrix transport arg is ignored, so they run as a single streamableHttp-labelled cell to avoid duplicate runs.',
        deferred:
            'removed in v2: the bundled dynamic client registration endpoint no longer exists, so its redirect_uri scheme validation cannot be exercised (this was a knownFailure on v1.x).'
    },
    'hosting:auth:as:redirect-uri-binding': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization#open-redirection',
        behavior:
            "The bundled token endpoint rejects an authorization-code exchange whose `redirect_uri` differs from the one used at authorize; the bundled authorize endpoint rejects a `redirect_uri` not in the client's registered list without redirecting to it.",
        transports: ['streamableHttp'],
        note: 'These exercise the HTTP hosting/auth layer (mostly over real Express); the matrix transport arg is ignored, so they run as a single streamableHttp-labelled cell to avoid duplicate runs.',
        deferred:
            'removed in v2: the bundled authorize and token endpoints no longer exist, so redirect_uri binding across authorize and token cannot be exercised.'
    },
    'hosting:session:post-termination-404': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#session-management',
        behavior: 'After a session is terminated, any further request carrying that session ID is answered with 404 Not Found.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting layer and session management; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.',
        knownFailures: [
            {
                note: 'The documented per-session hosting pattern (hostPerSession) removes the transport from the session map on DELETE via onsessionclosed and answers any later request carrying the stale Mcp-Session-Id with 400 at the app level, so the spec-required 404 is never produced.'
            }
        ]
    },
    'hosting:auth:query-token-ignored': {
        source: 'sdk',
        behavior: 'An access token presented in the URI query string is not accepted; the request is treated as unauthenticated.',
        transports: ['streamableHttp'],
        note: 'These exercise the HTTP hosting/auth layer (mostly over real Express); the matrix transport arg is ignored, so they run as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'hosting:auth:as:authorize-requires-pkce': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization#authorization-code-protection',
        behavior: 'The bundled authorization endpoint rejects an authorize request that omits `code_challenge` with `invalid_request`.',
        transports: ['streamableHttp'],
        note: 'These exercise the HTTP hosting/auth layer (mostly over real Express); the matrix transport arg is ignored, so they run as a single streamableHttp-labelled cell to avoid duplicate runs.',
        deferred:
            'removed in v2: the bundled authorization endpoint no longer exists, so PKCE enforcement at authorize cannot be exercised.'
    },
    'hosting:auth:as:verifier-mismatch': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization#authorization-code-protection',
        behavior:
            'The bundled token endpoint rejects an authorization-code exchange whose `code_verifier` does not hash to the stored `code_challenge` with `invalid_grant`.',
        transports: ['streamableHttp'],
        note: 'These exercise the HTTP hosting/auth layer (mostly over real Express); the matrix transport arg is ignored, so they run as a single streamableHttp-labelled cell to avoid duplicate runs.',
        deferred:
            'removed in v2: the bundled token endpoint no longer exists, so code_verifier checking at token exchange cannot be exercised.'
    },
    'hosting:auth:as:code-single-use': {
        source: 'sdk',
        behavior:
            'An authorization code can be exchanged exactly once; a second exchange of the same code is rejected with `invalid_grant`. Enforced by the provider deleting the code on first use; the handler relies on `the stored authorization code` returning None.',
        transports: ['streamableHttp'],
        note: 'These exercise the HTTP hosting/auth layer (mostly over real Express); the matrix transport arg is ignored, so they run as a single streamableHttp-labelled cell to avoid duplicate runs.',
        deferred:
            'removed in v2: the bundled token endpoint no longer exists, so single-use authorization-code exchange cannot be exercised.'
    },
    'hosting:http:protocol-version-default': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#protocol-version-header',
        behavior:
            'When no MCP-Protocol-Version header is received and the version cannot be determined another way, the server assumes protocol version 2025-03-26.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting layer; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },

    // Client transport: streamableHttp

    'client-transport:http:404-surfaces': {
        source: 'sdk',
        behavior: 'A 404 (session expired) on a request surfaces as an error to the caller.',
        transports: ['streamableHttp'],
        note: 'Session-id continuity testing requires the per-session host (404 is session-not-found).'
    },
    'client-transport:http:session-404-reinitialize': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#session-management',
        behavior:
            'A 404 in response to a request carrying a session ID makes the client start a new session with a fresh InitializeRequest and no session ID attached.',
        transports: ['streamableHttp'],
        note: 'This exercises the StreamableHTTP client transport directly; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.',
        knownFailures: [
            {
                note: 'On a 404 for an existing session the transport throws StreamableHTTPError (streamableHttp.ts:551) and never re-initializes — no session recovery is attempted.'
            }
        ]
    },
    'client-transport:http:accept-header-get': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#listening-for-messages-from-the-server',
        behavior: 'The client GET to the MCP endpoint includes an Accept header listing text/event-stream.',
        transports: ['streamableHttp'],
        note: 'This exercises the StreamableHTTP client transport directly; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-transport:http:accept-header-post': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#sending-messages-to-the-server',
        behavior: 'Every client POST to the MCP endpoint includes an Accept header listing both application/json and text/event-stream.',
        transports: ['streamableHttp'],
        note: 'This exercises the StreamableHTTP client transport directly; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-transport:http:concurrent-streams': {
        source: 'sdk',
        behavior: 'Multiple concurrent POST-initiated SSE streams each deliver their response to the right caller.',
        transports: ['streamableHttp'],
        note: 'This exercises the StreamableHTTP client transport directly; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'typescript:client-transport:http:custom-fetch': {
        source: 'sdk',
        behavior: 'A custom fetch in options is used for all HTTP including OAuth; global fetch is not called.',
        transports: ['streamableHttp'],
        note: 'This exercises the StreamableHTTP client transport directly; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-transport:http:custom-headers': {
        source: 'sdk',
        behavior: 'Caller-supplied headers are sent on every POST, GET, and DELETE to the MCP endpoint.',
        transports: ['streamableHttp'],
        note: 'This exercises the StreamableHTTP client transport directly; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-transport:http:json-response-parsed': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#sending-messages-to-the-server',
        behavior: 'A Content-Type application/json response is parsed as a single JSON-RPC message.',
        transports: ['streamableHttp'],
        note: 'This exercises the StreamableHTTP client transport directly; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-transport:http:no-reconnect-after-close': {
        source: 'sdk',
        behavior: 'After the transport is closed, no further reconnection attempts are scheduled.',
        transports: ['streamableHttp'],
        note: 'This exercises the StreamableHTTP client transport directly; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-transport:http:no-reconnect-after-response': {
        source: 'sdk',
        behavior: 'A POST-initiated stream that already delivered its response is not reconnected when it closes.',
        transports: ['streamableHttp'],
        note: 'This exercises the StreamableHTTP client transport directly; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-transport:http:protocol-version-header': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#protocol-version-header',
        behavior: 'After initialization, the client sends the negotiated MCP-Protocol-Version header on every subsequent HTTP request.',
        transports: ['streamableHttp'],
        note: 'This exercises the StreamableHTTP client transport directly; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'typescript:client-transport:http:protocol-version-stored': {
        source: 'sdk',
        behavior: 'transport.protocolVersion is populated after connect() completes.',
        transports: ['streamableHttp'],
        note: 'This exercises the StreamableHTTP client transport directly; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-transport:http:reconnect-get': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#resumability-and-redelivery',
        behavior: 'A standalone GET SSE stream that errors is reconnected with the Last-Event-ID of the last received event.',
        transports: ['streamableHttp'],
        note: 'This exercises the StreamableHTTP client transport directly; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-transport:http:reconnect-post-priming': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#sending-messages-to-the-server',
        behavior:
            'A POST-initiated SSE stream that errors before delivering its response is reconnected only if a priming event (an event carrying an ID) was received on it.',
        transports: ['streamableHttp'],
        note: 'This exercises the StreamableHTTP client transport directly; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-transport:http:reconnect-retry-value': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#sending-messages-to-the-server',
        behavior: 'Reconnection delay uses the SSE retry: value if sent; otherwise exponential backoff up to maxRetries.',
        transports: ['streamableHttp'],
        note: 'This exercises the StreamableHTTP client transport directly; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-transport:http:resume-stream-api': {
        source: 'sdk',
        behavior: 'The client can capture a resumption token, reconnect with the same session id, and receive the notifications it missed.',
        transports: ['streamableHttp'],
        note: 'This exercises the StreamableHTTP client transport directly; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-transport:http:session-stored': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#session-management',
        behavior: 'The Mcp-Session-Id returned by initialize is stored by the client transport and sent on every subsequent request.',
        transports: ['streamableHttp'],
        note: 'This exercises the StreamableHTTP client transport directly; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-transport:http:sse-405-tolerated': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#listening-for-messages-from-the-server',
        behavior: 'Opening the standalone GET SSE stream tolerates a 405 response without failing the connection.',
        transports: ['streamableHttp'],
        note: 'This exercises the StreamableHTTP client transport directly; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-transport:http:terminate-405-ok': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#session-management',
        behavior: 'Session termination succeeds without error if the server answers 405 (termination unsupported).',
        transports: ['streamableHttp'],
        note: 'This exercises the StreamableHTTP client transport directly; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-transport:http:body-stream-error-preserved': {
        source: 'sdk',
        behavior:
            'When the SSE response body stream errors during read, transport.onerror is invoked with an Error that preserves the original thrown error (as the instance itself or via .cause), not a string-interpolated wrapper that discards its type and stack.',
        transports: ['streamableHttp'],
        note: 'Session-id continuity testing requires the per-session host (validates session recovery/GET stream behavior).'
    },

    // Client auth

    'client-auth:401-after-auth-throws': {
        source: 'sdk',
        behavior: 'If the server still returns 401 after a successful authorization, the client fails instead of looping.',
        transports: ['streamableHttp'],
        note: 'These exercise the HTTP hosting/auth layer (mostly over real Express); the matrix transport arg is ignored, so they run as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-auth:401-triggers-flow': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization#protected-resource-metadata-discovery-requirements',
        behavior: 'A 401 on a request triggers the OAuth authorization flow once.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting/auth layer and OAuth client; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-auth:negotiation:auth-before-era': {
        source: 'sdk',
        behavior:
            "An OAuth-protected legacy server is reachable under versionNegotiation mode 'auto': the connect-time probe's 401 propagates the auth challenge (UnauthorizedError) without deciding the era — auth settles first, era second — and after finishAuth the reconnect re-probes with the token, takes the legacy server's real server/discover rejection as the era evidence, completes the legacy initialize, and serves tools/call.",
        transports: ['streamableHttp'],
        note: "Wire-order pin: exactly two server/discover POSTs — the pre-auth one 401'd by the auth wall, the post-auth one answered by the legacy stack — then a single initialize, only after the second probe. Same single-cell setup as the rest of the client-auth family (self-contained body; the matrix transport arg is ignored)."
    },
    'client-auth:403-scope-upgrade': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization#step-up-authorization-flow',
        behavior: 'A 403 with WWW-Authenticate triggers a scope-upgrade authorization attempt; repeated 403s do not loop.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting/auth layer and OAuth client; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-auth:stepup:scope-union': {
        source: 'https://modelcontextprotocol.io/specification/draft/basic/authorization#step-up-authorization-flow',
        behavior:
            'On 403 insufficient_scope the transport re-authorizes with the union of its previously-requested scope and the challenged scope (computeScopeUnion); the union is a plain string-set dedup with no hierarchical collapse.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting/auth layer and OAuth client; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-auth:stepup:retry-cap': {
        source: 'https://modelcontextprotocol.io/specification/draft/basic/authorization#step-up-authorization-flow',
        behavior:
            'Step-up re-authorization is bounded per send by maxStepUpRetries (default 1), independent of WWW-Authenticate header content; reaching the cap throws an SdkHttpError without further auth() calls.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting/auth layer and OAuth client; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-auth:stepup:throw-mode': {
        source: 'sdk',
        behavior:
            "With onInsufficientScope: 'throw', a 403 insufficient_scope throws InsufficientScopeError carrying {requiredScope, resourceMetadataUrl, errorDescription} and never calls auth().",
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting/auth layer and OAuth client; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-auth:stepup:get-stream-403': {
        source: 'https://modelcontextprotocol.io/specification/draft/basic/authorization#step-up-authorization-flow',
        behavior:
            'The GET listen-stream open path applies the same 403 insufficient_scope step-up handling as the POST send path (same throw-mode short-circuit, same scope union, same per-open retry cap).',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting/auth layer and OAuth client; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-auth:stepup:refresh-bypass-on-superset': {
        source: 'https://modelcontextprotocol.io/specification/draft/basic/authorization#step-up-authorization-flow',
        behavior:
            "On 403 insufficient_scope step-up: when the union scope is a strict superset of the current token's granted scope, auth() bypasses the refresh-token branch (forceReauthorization) and forces a fresh authorization request so the widened scope reaches the AS; when the token already covers the union, refresh is used.",
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting/auth layer and OAuth client; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-auth:as-metadata-discovery:priority-order': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization#authorization-server-metadata-discovery',
        behavior:
            'The client discovers authorization-server metadata by trying, in order, the OAuth path-inserted, OIDC path-inserted, and OIDC path-appended well-known URLs (with the root-path forms when the issuer URL has no path).',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting/auth layer and OAuth client; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-auth:bearer-header:every-request': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization#token-requirements',
        behavior:
            'Once authorized, the client sends the bearer token in the Authorization header on every HTTP request to the MCP server, never in the query string.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting/auth layer and OAuth client; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-auth:cimd': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization#client-id-metadata-document',
        behavior: 'The client can use a client-ID metadata document URL as its OAuth client_id instead of registration.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting/auth layer and OAuth client; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-auth:client-credentials': {
        source: 'sdk',
        behavior:
            'A client-credentials provider obtains a token without user interaction and the resulting bearer token authorizes subsequent requests.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting/auth layer and OAuth client; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-auth:dcr': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization#dynamic-client-registration',
        behavior: 'The client performs dynamic client registration against the authorization server when no client_id is preconfigured.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting/auth layer and OAuth client; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-auth:invalid-client-clears-all': {
        source: 'sdk',
        behavior: 'An invalid-client or unauthorized-client error during authorization invalidates all stored credentials.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting/auth layer and OAuth client; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-auth:invalid-grant-clears-tokens': {
        source: 'sdk',
        behavior: 'An invalid-grant error during authorization invalidates only the stored tokens.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting/auth layer and OAuth client; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-auth:pkce:refuse-if-unsupported': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization#authorization-code-protection',
        behavior: 'Client refuses to proceed when AS metadata advertises code_challenge_methods_supported without S256.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting/auth layer and OAuth client; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-auth:pkce:s256': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization#authorization-code-protection',
        behavior: 'The authorization request includes a PKCE S256 code challenge and the token request includes the matching verifier.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting/auth layer and OAuth client; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'typescript:client-auth:authorize:single-prompt': {
        source: 'https://www.rfc-editor.org/rfc/rfc6749#section-3.1',
        behavior:
            'When the advertised authorization endpoint already has a prompt, the authorization URL carries prompt once: consent when the client adds it for offline_access, otherwise the advertised value.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting/auth layer and OAuth client; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-auth:pre-registration': {
        source: 'sdk',
        behavior: 'A client with statically preconfigured credentials skips dynamic registration and uses them directly.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting/auth layer and OAuth client; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-auth:private-key-jwt': {
        source: 'sdk',
        behavior: 'The client can authenticate the client-credentials grant with a signed JWT assertion.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting/auth layer and OAuth client; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-auth:prm-discovery:fallback-order': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization#protected-resource-metadata-discovery-requirements',
        behavior:
            'The client uses resource_metadata from WWW-Authenticate when present, then falls back to the well-known protected-resource locations in the documented order.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting/auth layer and OAuth client; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-auth:prm-resource-mismatch': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization#authorization-server-location',
        behavior:
            "The client refuses to proceed when the protected-resource metadata's resource field does not match the server URL it is connecting to.",
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting/auth layer and OAuth client; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-auth:resource-parameter': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization#resource-parameter-implementation',
        behavior:
            'The client includes the canonical server URI as the resource parameter in both the authorization request and the token request.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting/auth layer and OAuth client; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-auth:scope-selection:priority': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization#scope-selection-strategy',
        behavior:
            'Client selects requested scope from the WWW-Authenticate scope param if present; otherwise uses scopes_supported from the PRM document; otherwise omits scope.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting/auth layer and OAuth client; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'typescript:client-auth:state:verify': {
        source: 'sdk',
        behavior: 'SDK calls provider.state?.() and includes the returned value as the state parameter in the authorize URL.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting/auth layer and OAuth client; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-auth:token-endpoint-auth-method': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization#token-request',
        behavior: 'The client authenticates to the token endpoint using the auth method established at registration.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting/auth layer and OAuth client; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-auth:low-level:discover-and-exchange': {
        source: 'sdk',
        behavior:
            'The low-level auth helpers compose standalone: discoverOAuthProtectedResourceMetadata → discoverAuthorizationServerMetadata → startAuthorization → exchangeAuthorization, called directly (without the auth() orchestrator or an OAuthClientProvider), chain their outputs to inputs and yield valid OAuthTokens against a live AS.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting/auth layer and OAuth client; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-auth:middleware:with-oauth': {
        source: 'sdk',
        behavior:
            'withOAuth(provider, baseUrl) wraps a fetch: adds Authorization: Bearer from provider.tokens(); on 401 it runs the auth() flow (discovery/refresh) and retries once with the fresh token; a REDIRECT result or a second 401 throws UnauthorizedError.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting/auth layer and OAuth client; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-auth:private-key-jwt:static-assertion': {
        source: 'sdk',
        behavior:
            'StaticPrivateKeyJwtProvider authenticates the client_credentials grant by sending a caller-supplied pre-built JWT verbatim as client_assertion (jwt-bearer), with a fixed client_id so DCR is skipped — no per-request signing.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting/auth layer and OAuth client; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-auth:refresh:transparent': {
        source: 'sdk',
        behavior:
            'An access token the client considers expired is transparently refreshed before the next request, using the stored refresh token; the refresh request includes the resource indicator and the new token is persisted.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting/auth layer and OAuth client; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-auth:refresh:no-scope-by-default': {
        source: 'sdk',
        behavior:
            'Unless the provider implements scopeForRefresh(), a refresh request carries grant_type, refresh_token, the resource indicator and client authentication only: no scope parameter, even when the stored tokens record a scope.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting/auth layer and OAuth client; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-auth:refresh:scope-opt-in': {
        source: 'sdk',
        behavior:
            'A provider that implements scopeForRefresh(tokens) has the returned scope sent on every refresh request, and that scope is saved with the new tokens when the refresh response has none, so a client stays signed in across expiries at an authorization server that rejects a refresh without scope.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting/auth layer and OAuth client; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-auth:as-metadata-discovery:issuer-validation': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization#authorization-server-metadata-discovery',
        behavior:
            'The client rejects authorization-server metadata whose issuer does not match the URL the metadata was retrieved from (RFC 8414 section 3.3).',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting/auth layer and OAuth client; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-auth:iss:match': {
        addedInSpecVersion: '2026-07-28',
        source: 'https://modelcontextprotocol.io/specification/draft/basic/authorization#authorization-response-issuer-validation',
        behavior:
            "When the authorization callback's iss exactly matches the issuer recorded from validated AS metadata, finishAuth() proceeds to redeem the authorization code (RFC 9207 §2.4, table row 1).",
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting/auth layer and OAuth client; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-auth:iss:mismatch-reject': {
        addedInSpecVersion: '2026-07-28',
        source: 'https://modelcontextprotocol.io/specification/draft/basic/authorization#authorization-response-issuer-validation',
        behavior:
            "When the authorization callback's iss differs from the recorded issuer, the client throws IssuerMismatchError (kind 'authorization_response') and does not transmit the authorization code to any token endpoint.",
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting/auth layer and OAuth client; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-auth:iss:supported-missing-reject': {
        addedInSpecVersion: '2026-07-28',
        source: 'https://modelcontextprotocol.io/specification/draft/basic/authorization#authorization-response-issuer-validation',
        behavior:
            'When the AS metadata advertises authorization_response_iss_parameter_supported: true and the callback carries no iss, the client throws IssuerMismatchError before redeeming the code (table row 2).',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting/auth layer and OAuth client; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-auth:iss:unadvertised-proceed': {
        addedInSpecVersion: '2026-07-28',
        source: 'https://modelcontextprotocol.io/specification/draft/basic/authorization#authorization-response-issuer-validation',
        behavior:
            'When the AS metadata does not advertise authorization_response_iss_parameter_supported and the callback carries no iss, the client proceeds with the code exchange (table row 4).',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting/auth layer and OAuth client; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-auth:iss:no-normalize': {
        addedInSpecVersion: '2026-07-28',
        source: 'https://modelcontextprotocol.io/specification/draft/basic/authorization#authorization-response-issuer-validation',
        behavior:
            'iss comparison is simple string comparison only — scheme/host case folding, default-port elision, trailing-slash, and percent-encoding normalization are NOT applied; any such difference is rejected as a mismatch.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting/auth layer and OAuth client; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-auth:iss:opt-out': {
        addedInSpecVersion: '2026-07-28',
        source: 'sdk',
        behavior:
            'AuthOptions.skipIssuerMetadataValidation: true suppresses only the RFC 8414 §3.3 metadata-issuer-echo check (AU-02) — it does not relax the RFC 9207 callback-iss validation, which continues to reject mismatches.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting/auth layer and OAuth client; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-auth:finishauth:urlsearchparams-sanitizes': {
        addedInSpecVersion: '2026-07-28',
        source: 'https://modelcontextprotocol.io/specification/draft/basic/authorization#authorization-response-issuer-validation',
        behavior:
            "transport.finishAuth(URLSearchParams) extracts code and iss, validates iss against the recorded issuer first, and on mismatch throws IssuerMismatchError without surfacing the callback's error/error_description/error_uri values; the authorization code is never sent to a token endpoint.",
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting/auth layer and OAuth client; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'hosting:auth:as-iss-emission': {
        addedInSpecVersion: '2026-07-28',
        source: 'https://modelcontextprotocol.io/specification/draft/basic/authorization#authorization-response-issuer-validation',
        behavior:
            "The bundled authorization server (mcpAuthRouter from @modelcontextprotocol/server-legacy) advertises authorization_response_iss_parameter_supported (default true; derived from the provider) and its authorize handler appends iss (RFC 9207 §2) to every redirect — success and error — issued to the client's redirect_uri without requiring OAuthServerProvider.authorize() to do so.",
        transports: ['streamableHttp'],
        note: 'These exercise the HTTP hosting/auth layer (mostly over real Express); the matrix transport arg is ignored, so they run as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-auth:prm-discovery:no-prm-fallback': {
        source: 'sdk',
        behavior:
            "When every protected-resource metadata probe fails, the client falls back to discovering authorization-server metadata directly at the MCP server's origin (the legacy 2025-03-26 path) rather than aborting.",
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting/auth layer and OAuth client; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-auth:dcr:app-type-heuristic': {
        source: 'https://modelcontextprotocol.io/specification/draft/basic/authorization/client-registration#application-type',
        behavior:
            "When clientMetadata.application_type is omitted, Dynamic Client Registration defaults it from the redirect URIs: a loopback host or custom URI scheme yields 'native', otherwise 'web' (SEP-837).",
        transports: ['streamableHttp'],
        addedInSpecVersion: '2026-07-28',
        note: 'This exercises the HTTP hosting/auth layer and OAuth client; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-auth:dcr:app-type-override': {
        source: 'https://modelcontextprotocol.io/specification/draft/basic/authorization/client-registration#application-type',
        behavior:
            'A consumer-set clientMetadata.application_type is sent verbatim in Dynamic Client Registration; the SDK heuristic never overwrites it.',
        transports: ['streamableHttp'],
        addedInSpecVersion: '2026-07-28',
        note: 'This exercises the HTTP hosting/auth layer and OAuth client; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-auth:dcr:registration-rejected-error': {
        source: 'https://modelcontextprotocol.io/specification/draft/basic/authorization/client-registration#application-type',
        behavior:
            "When the authorization server rejects Dynamic Client Registration, the SDK throws RegistrationRejectedError carrying the HTTP status, raw body, and the submitted metadata so callers can retry with adjusted metadata; the auth() orchestrator's OAuthError retry path does not swallow it.",
        transports: ['streamableHttp'],
        addedInSpecVersion: '2026-07-28',
        note: 'This exercises the HTTP hosting/auth layer and OAuth client; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-auth:dcr:grant-types-default': {
        source: 'https://modelcontextprotocol.io/specification/draft/basic/authorization#refresh-token-grant',
        behavior:
            "When clientMetadata.grant_types is omitted, Dynamic Client Registration defaults it to ['authorization_code', 'refresh_token'] so authorization servers may issue refresh tokens (SEP-2207); a consumer-set grant_types is never rewritten.",
        transports: ['streamableHttp'],
        addedInSpecVersion: '2026-07-28',
        note: 'This exercises the HTTP hosting/auth layer and OAuth client; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-auth:token-endpoint:https-guard': {
        source: 'https://modelcontextprotocol.io/specification/draft/basic/authorization#refresh-token-grant',
        behavior:
            "The token-exchange and refresh paths refuse to send credentials to a non-https token endpoint (localhost / *.localhost / 127.0.0.1 / ::1 exempt) by throwing InsecureTokenEndpointError, and auth()'s refresh branch surfaces it instead of falling through to a fresh /authorize redirect.",
        transports: ['streamableHttp'],
        addedInSpecVersion: '2026-07-28',
        note: 'This exercises the HTTP hosting/auth layer and OAuth client; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-auth:refresh:rotation-handling': {
        source: 'https://modelcontextprotocol.io/specification/draft/basic/authorization#refresh-token-grant',
        behavior:
            'On refresh, a new refresh_token returned by the AS replaces the prior one; if the AS omits refresh_token the prior one is preserved; the SDK never assumes a refresh_token will be issued (SEP-2207).',
        transports: ['streamableHttp'],
        note: 'Verify-only pin of behavior already correct at the v2 baseline. Runs as a single streamableHttp-labelled cell.'
    },
    'client-auth:scope:offline-access-gate': {
        source: 'https://modelcontextprotocol.io/specification/draft/basic/authorization#refresh-token-grant',
        behavior:
            "The client appends offline_access to the requested scope only when the authorization server's metadata advertises it in scopes_supported and the client's grant_types includes refresh_token (SEP-2207).",
        transports: ['streamableHttp'],
        note: 'Verify-only pin of behavior already correct at the v2 baseline. Runs as a single streamableHttp-labelled cell.'
    },
    'client-auth:as-migration:reregister': {
        addedInSpecVersion: '2026-07-28',
        source: 'https://modelcontextprotocol.io/specification/draft/basic/authorization/client-registration#authorization-server-migration',
        behavior:
            "When the protected resource's authorization_servers list changes to a different issuer, auth() reads back the issuer-stamped client credential as undefined (key not found) and re-runs Dynamic Client Registration at the new authorization server.",
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting/auth layer and OAuth client; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-auth:as-migration:no-cred-reuse': {
        addedInSpecVersion: '2026-07-28',
        source: 'https://modelcontextprotocol.io/specification/draft/basic/authorization/client-registration#authorization-server-migration',
        behavior:
            'A single-slot OAuthClientProvider that round-trips the SDK-stamped value is protected: the previous-AS client_id is never transmitted to any endpoint of the new authorization server because the issuer stamp reads back as undefined.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting/auth layer and OAuth client; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-auth:as-migration:no-token-reuse': {
        addedInSpecVersion: '2026-07-28',
        source: 'https://modelcontextprotocol.io/specification/draft/basic/authorization/client-registration#authorization-server-migration',
        behavior:
            "auth() never POSTs a refresh_token to a different authorization server's token endpoint: a token whose issuer stamp does not match the resolved AS reads back as undefined and the refresh branch is skipped.",
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting/auth layer and OAuth client; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-auth:as-migration:cimd-portable': {
        addedInSpecVersion: '2026-07-28',
        source: 'https://modelcontextprotocol.io/specification/draft/basic/authorization/client-registration#authorization-server-migration',
        behavior:
            'CIMD (URL-based) client_ids are portable across authorization servers: when the issuer changes, auth() re-saves the same clientMetadataUrl as the client_id at the new AS without dynamic registration.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting/auth layer and OAuth client; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-auth:as-migration:m2m-expected-issuer': {
        addedInSpecVersion: '2026-07-28',
        source: 'https://modelcontextprotocol.io/specification/draft/basic/authorization/client-registration#authorization-server-migration',
        behavior:
            'ClientCredentialsProvider (and the other m2m providers) constructed with expectedIssuer refuse to send the static credential to a different authorization server: the issuer-stamped clientInformation() is discarded and auth() fails before any token request.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting/auth layer and OAuth client; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },

    // Client middleware (SDK)

    'client-middleware:compose': {
        source: 'sdk',
        behavior:
            'applyMiddlewares(...mw) chains createMiddleware-built handlers in declaration order around a base fetch; passed as the transport fetch option, each layer can read/mutate request init and the result reaches the server.',
        transports: ['streamableHttp'],
        note: 'Exercises the client fetch middleware over HTTP; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-middleware:with-logging': {
        source: 'sdk',
        behavior:
            'withLogging() wraps fetch: invokes the configured logger once per HTTP request with {method, url, status, duration} and passes the response through unmodified so the MCP call result is unaffected.',
        transports: ['streamableHttp'],
        note: 'Exercises the client fetch middleware over HTTP; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },

    // stdio transport

    'transport:stdio:clean-shutdown': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle#shutdown',
        behavior: "Closing the client transport closes the child process's stdin and the server exits cleanly.",
        transports: ['stdio'],
        note: 'Spawn-based tests against the real StdioClientTransport child process; only meaningful on stdio.'
    },
    'transport:stdio:no-embedded-newlines': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#stdio',
        behavior: 'Serialized JSON-RPC messages on stdio contain no embedded newlines; one message per line.',
        transports: ['stdio'],
        note: 'Spawn-based tests against the real StdioClientTransport child process; only meaningful on stdio.'
    },
    'transport:stdio:shutdown-escalation': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle#stdio',
        behavior:
            'If the server process does not exit after stdin is closed, the client transport terminates it (and kills it if still alive) after a grace period.',
        transports: ['stdio'],
        note: 'Spawn-based tests against the real StdioClientTransport child process; only meaningful on stdio.'
    },
    'transport:stdio:stderr-passthrough': {
        source: 'sdk',
        behavior: 'Server stderr is available to the client and is not consumed by the transport.',
        transports: ['stdio'],
        note: 'Spawn-based tests against the real StdioClientTransport child process; only meaningful on stdio.'
    },
    'transport:stdio:default-env-safelist': {
        source: 'sdk',
        behavior:
            'StdioClientTransport spawned with no `env` option passes only DEFAULT_INHERITED_ENV_VARS (PATH, HOME, USER, …) to the child; arbitrary parent process.env entries (secrets) are not inherited. getDefaultEnvironment() is the public helper that produces this safelist.',
        transports: ['stdio'],
        note: 'Spawn-based tests against the real StdioClientTransport child process; only meaningful on stdio.'
    },

    // Composite end-to-end flows

    'flow:compat:dual-transport-server': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#backwards-compatibility',
        behavior:
            'A single server instance can serve streamable HTTP and the legacy SSE transport concurrently; clients on either transport can call the same tools.',
        transports: ['streamableHttp'],
        note: 'This is an HTTP-specific compatibility flow; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs. The SSE half is hosted with SSEServerTransport from @modelcontextprotocol/server-legacy/sse.'
    },
    'flow:compat:streamable-then-sse-fallback': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#backwards-compatibility',
        behavior:
            'When a streamable HTTP initialize fails with 400, 404, or 405, falling back to the legacy SSE client transport against the same server connects successfully.',
        transports: ['streamableHttp'],
        note: 'This is an HTTP-specific compatibility flow; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'flow:elicitation:multi-step-form': {
        transports: STATEFUL_TRANSPORTS,
        source: 'sdk',
        behavior:
            'A single tool handler issues sequential elicitations; an accept on one step feeds the next, and a decline or cancel at any step short-circuits to a final result.',
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'flow:elicitation:url-at-session-init': {
        transports: ['streamableHttp'],
        source: 'sdk',
        behavior:
            'The server can issue a URL-mode elicitation over the standalone GET stream immediately after session initialization, before any client request.',
        note: 'This is an HTTP-specific flow requiring session management and a standalone GET stream; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'flow:elicitation:url-required-then-retry': {
        transports: STATEFUL_TRANSPORTS,
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation#url-elicitation-required-error',
        behavior:
            'A tool call rejected with the URL-elicitation-required error can be retried successfully after the client completes the URL flow and the server announces completion.',
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'flow:multi-client:stateful-isolation': {
        transports: ['streamableHttp'],
        source: 'sdk',
        behavior:
            'Independent clients connected to one stateful server each receive a distinct session and only the notifications produced by their own requests.',
        note: 'This is an HTTP-specific flow requiring session management; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'flow:oauth:authorization-code-roundtrip': {
        transports: ['streamableHttp'],
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization#authorization-flow-steps',
        behavior:
            'Connecting to a protected server walks the authorization-code flow end to end: the first attempt requires authorization, the code is exchanged, and a subsequent connection succeeds.',
        note: 'End-to-end authorization-code journey (401 → discovery → DCR → redirect → finishAuth → authorized reconnect); the individual mechanisms are covered by the client-auth:* requirements. This exercises the HTTP hosting/auth layer and OAuth client; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'flow:resume:tool-call-resumption-token': {
        transports: ['streamableHttp'],
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#resumability-and-redelivery',
        behavior:
            'A tool call interrupted mid-stream is transparently resumed by the client transport using the last-seen event id, delivering only the remaining notifications and the final result.',
        note: 'Resumability requires a per-session transport with an EventStore and a standalone GET stream; stateless hosting has neither.'
    },
    'flow:session:terminate-then-reconnect': {
        transports: ['streamableHttp'],
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#session-management',
        behavior: 'After terminating a session, a fresh connection obtains a new session id and operations succeed.',
        note: 'This is an HTTP-specific flow requiring session management; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'flow:tool-result:resource-link-follow': {
        transports: [...STATEFUL_TRANSPORTS, 'entryStateless', 'entryModern'],
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/tools#resource-links',
        behavior:
            'A resource_link returned by a tool call can be followed with resources/read on the linked URI to retrieve the referenced contents.',
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these. The createMcpHandler entry arms are included: the body is plain client→server request/response (a tools/call, then a resources/read against the same statically-registered factory), so the per-request entry serves it on both eras.'
    },
    'flow:proxy:forward-tools-resources': {
        transports: ['inMemory', 'streamableHttp'],
        source: 'sdk',
        behavior:
            "A proxy node composing a low-level Server (downstream) with a Client (upstream) forwards tools/list and resources/list; the downstream caller receives the upstream server's tool and resource lists with names, schemas, and _meta intact (mcp-proxy / mcp-remote / firebase-tools shape).",
        note: 'This is a multi-hop proxy flow that should work across transports; restricted to inMemory and streamableHttp to avoid test matrix bloat.'
    },
    // v2 features
    'standardschema:tool:valibot-input': {
        source: 'sdk',
        behavior:
            "registerTool() accepts a valibot object schema wrapped with @valibot/to-json-schema's toStandardJsonSchema() as inputSchema: tools/list advertises the derived JSON Schema and tools/call passes validated, parsed arguments to the handler."
    },
    'standardschema:tool:arktype-input': {
        source: 'sdk',
        behavior:
            'registerTool() accepts an arktype type as inputSchema: tools/list advertises the JSON Schema derived from it and tools/call passes validated, parsed arguments to the handler.'
    },
    'standardschema:tool:output-schema-validation': {
        source: 'sdk',
        behavior:
            'When a tool declares outputSchema, a handler return whose structuredContent does not conform is rejected by the server with JSON-RPC -32602 instead of being returned to the caller.',
        knownFailures: [
            {
                note: "McpServer's tools/call handler catches the output-validation ProtocolError (-32602) and returns it as an isError result instead of a JSON-RPC error; the nonconforming structuredContent is still withheld from the caller."
            }
        ]
    },
    'standardschema:prompt:args-schema': {
        source: 'sdk',
        behavior:
            'registerPrompt() accepts any Standard Schema as argsSchema: prompts/list exposes the argument names derived from it and prompts/get arguments are validated against it before the callback runs.'
    },
    'standardschema:tool:invalid-args-rejected': {
        source: 'sdk',
        behavior:
            'tools/call arguments that fail the registered Standard Schema validation are rejected with JSON-RPC -32602 (Input validation error) and the tool handler is not invoked.',
        knownFailures: [
            {
                note: "McpServer's tools/call handler catches the input-validation ProtocolError (-32602) and returns it as an isError result, so callTool() resolves instead of rejecting; the handler is still not invoked."
            }
        ]
    },
    'validators:from-json-schema:tool-roundtrip': {
        source: 'sdk',
        behavior:
            'A tool registered with fromJsonSchema(rawJsonSchema) advertises that JSON Schema in tools/list and accepts conforming arguments end to end.'
    },
    'validators:from-json-schema:invalid-args-rejected': {
        source: 'sdk',
        behavior:
            'tools/call arguments violating the JSON Schema wrapped by fromJsonSchema() are rejected with JSON-RPC -32602 and the handler is not invoked.',
        knownFailures: [
            {
                note: "McpServer's tools/call handler catches the input-validation ProtocolError (-32602) and returns it as an isError result, so callTool() resolves instead of rejecting; the handler is still not invoked."
            }
        ]
    },
    'validators:custom-validator:override': {
        source: 'sdk',
        behavior:
            'fromJsonSchema(schema, validator) uses the supplied jsonSchemaValidator implementation for argument validation instead of the runtime default.'
    },
    'guards:spec-type:call-tool-result': {
        source: 'sdk',
        behavior:
            'isSpecType.CallToolResult() returns true for a CallToolResult produced by a real tools/call and false for a structurally non-conforming value, narrowing the type for the caller.'
    },
    'guards:spec-type-schemas:sync-validate': {
        source: 'sdk',
        behavior:
            "specTypeSchemas.X['~standard'].validate() validates synchronously: it returns an object (not a Promise) carrying value for conforming input and issues for non-conforming input."
    },
    'hosting:hono:basic-flow': {
        source: 'sdk',
        behavior:
            "createMcpHonoApp() hosts an McpServer over real HTTP: a StreamableHTTPClientTransport pointed at the served app completes initialize, tools/list and tools/call against a WebStandardStreamableHTTPServerTransport mounted on the app's /mcp routes.",
        transports: ['streamableHttp'],
        note: 'This exercises the Hono hosting adapter over a real HTTP listener; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'hosting:hono:host-header-validation': {
        source: 'sdk',
        behavior:
            'A createMcpHonoApp() bound to the default localhost host rejects requests whose Host header is not an allowed localhost name with HTTP 403 (DNS-rebinding protection), while requests with a localhost Host succeed.',
        transports: ['streamableHttp'],
        note: 'This exercises the Hono hosting adapter over a real HTTP listener; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'hosting:fastify:basic-flow': {
        source: 'sdk',
        behavior:
            'createMcpFastifyApp() hosts an McpServer over real HTTP: a StreamableHTTPClientTransport pointed at the listening Fastify instance completes initialize, tools/list and tools/call against a WebStandardStreamableHTTPServerTransport wired to its /mcp routes.',
        transports: ['streamableHttp'],
        note: 'This exercises the Fastify hosting adapter over a real HTTP listener; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'hosting:fastify:host-header-validation': {
        source: 'sdk',
        behavior:
            'A createMcpFastifyApp() bound to the default localhost host rejects requests whose Host header is not an allowed localhost name with HTTP 403 (DNS-rebinding protection), while requests with a localhost Host succeed.',
        transports: ['streamableHttp'],
        note: 'This exercises the Fastify hosting adapter over a real HTTP listener; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'hosting:express:adapter-basic-flow': {
        source: 'sdk',
        behavior:
            'createMcpExpressApp() returns an Express app that, with a streamable HTTP server transport mounted on a POST route, serves a full initialize and tools/call exchange.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting layer; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'hosting:express:allowlist-ignores-case': {
        source: 'https://www.rfc-editor.org/rfc/rfc9110#section-4.2.3',
        behavior: 'Hostnames in the allowedHosts and allowedOrigins options of createMcpExpressApp() match regardless of case.',
        transports: ['streamableHttp'],
        note: 'This exercises the Express hosting layer; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'hosting:express:adapter-host-header-validation': {
        source: 'sdk',
        behavior:
            'An app created by createMcpExpressApp() with the default localhost host applies DNS-rebinding protection: a request whose Host header is not an allowed local host is rejected with 403 before reaching the MCP transport.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting layer; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs. The allowed-host control asserts initialize semantics per spec version: a 2026-era request is answered with the latest legacy version, since 2026-era revisions are never negotiated via initialize.'
    },

    // v2 features: dual-era serving (createMcpHandler entry, serveStdio stdio entry, result stamping)

    'typescript:hosting:entry:dual-era-one-factory': {
        source: 'sdk',
        behavior:
            'createMcpHandler serves one ctx-taking factory to both protocol eras on one endpoint: with the legacy "stateless" slot configured, a plain client is served per request via initialize, tools/list and tools/call on the 2025 era, and an auto-negotiating client reaches 2026-07-28 via server/discover (never initialize) and gets tools/call served with the per-request _meta envelope.',
        transports: ['entryStateless', 'entryModern'],
        note: 'Runs on the createMcpHandler entry arms (the same one-factory, legacy-stateless-slot handler shape on both): the entryStateless cell drives the 2025 leg through the slot and the entryModern cell drives the modern path, with the never-initialize/server-discover clauses asserted on the arm-recorded HTTP exchanges.'
    },
    'typescript:hosting:entry:pin-negotiation': {
        source: 'sdk',
        behavior:
            'A client pinned to the 2026-07-28 revision (versionNegotiation mode pin) connects to a strict createMcpHandler endpoint without ever sending initialize — its first request is server/discover — and an enveloped tools/call round-trips.',
        transports: ['entryModern'],
        addedInSpecVersion: '2026-07-28',
        note: "Runs on the entryModern arm (which hosts the entry strict via legacy: 'reject'; stateless legacy serving is the entry's own default); the body constructs the pinned client itself and asserts the never-initialize, discover-first and envelope clauses on the arm-recorded HTTP exchanges."
    },
    'typescript:hosting:entry:strict-rejects-legacy': {
        source: 'sdk',
        behavior:
            "A createMcpHandler endpoint configured strict (legacy: 'reject') rejects a 2025-shaped initialize with the unsupported-protocol-version error carrying the supported modern revisions in error.data.supported; nothing is silently served on the 2025 era in that mode (stateless legacy serving is the entry's default and must be turned off explicitly).",
        transports: ['entryModern'],
        addedInSpecVersion: '2026-07-28',
        note: "Runs on the entryModern arm (which hosts the entry strict via legacy: 'reject'); the 2025-shaped initialize and the plain-client connect attempt are driven against the harness-hosted endpoint via wired.fetch/wired.url. The numeric error code is asserted by message and supported-list shape only, since it shares a code with the still-disputed header/body mismatch family."
    },
    'typescript:hosting:entry:notification-202': {
        source: 'sdk',
        behavior:
            'A POST carrying only a notification is answered 202 Accepted with an empty body by a createMcpHandler endpoint on both legs: an envelope-less notification through the legacy stateless slot and an envelope-carrying notification on the modern path.',
        transports: ['entryStateless', 'entryModern'],
        note: 'Runs on the createMcpHandler entry arms; each cell POSTs the raw notification through wired.fetch so the HTTP contract (status code and empty body) is observed directly, and the arm selects which leg the notification rides. Delivery of the notification to the per-request server instance is pinned at unit level.'
    },
    'typescript:hosting:entry:modern-cacheable-stamping': {
        source: 'sdk',
        behavior:
            'Typed tools/list, resources/read and resources/list round trips negotiated on 2026-07-28 over a createMcpHandler endpoint succeed, and the wire results carry resultType "complete" plus the required ttlMs/cacheScope fields, with the configured-hint precedence observable on the wire: the per-resource cacheHint wins over the per-operation cacheHints entry (resources/read), a per-operation hint wins over the defaults (tools/list), and a result with no configured author is filled with the ttlMs 0 / cacheScope private defaults (resources/list).',
        transports: ['entryModern'],
        addedInSpecVersion: '2026-07-28',
        note: 'Runs on the entryModern arm; the typed round trips go through the wired negotiating client and the wire-level stamping is asserted on the arm-recorded response bytes. The top precedence rung — a handler-returned ttlMs/cacheScope value winning over every configured hint — is pinned at unit level and not exercised here.'
    },
    'typescript:hosting:entry:legacy-cacheable-suppression': {
        source: 'sdk',
        behavior:
            'A factory with every cache-hint author configured (per-operation cacheHints and a per-resource cacheHint), served to a plain 2025 client through the legacy stateless slot of a createMcpHandler endpoint, answers tools/list and resources/read with no resultType, ttlMs, cacheScope or cacheHint vocabulary anywhere in the response bytes.',
        transports: ['entryStateless'],
        removedInSpecVersion: '2026-07-28',
        note: 'The suppression invariant is a statement about 2025-era serving, so the requirement is bounded to the 2025-11-25 axis and runs on the entryStateless arm; the response bytes are asserted on the arm-recorded HTTP exchanges.'
    },
    'typescript:hosting:entry:byo-sessionful-legacy': {
        source: 'sdk',
        behavior:
            "A real sessionful legacy wiring (per-session WebStandardStreamableHTTPServerTransport instances keyed by Mcp-Session-Id) keeps serving the full 2025-era session lifecycle alongside a strict (legacy: 'reject') createMcpHandler endpoint via explicit user-land routing on the exported isLegacyRequest predicate: initialize issues an Mcp-Session-Id, a follow-up POST is served on that session, GET opens the standalone SSE stream, and DELETE tears the session down (a request carrying the dead session id answers 404), while envelope-claiming traffic is answered by the strict modern entry and never reaches the legacy wiring.",
        transports: ['entryStateless'],
        removedInSpecVersion: '2026-07-28',
        note: 'The lifecycle is a statement about 2025-era serving kept by an existing sessionful deployment, so the requirement is bounded to the 2025-11-25 axis (the entryStateless arm label). The handler-valued legacy option was removed from createMcpHandler, so the body hosts the documented replacement composition itself — isLegacyRequest in front of the existing wiring plus a strict entry — behind an in-process fetch instead of overriding the wire() arm. It pins the routing of body-less GET and DELETE to the legacy wiring, observed at the wiring as method/status/content-type; byte-level forwarding fidelity is not asserted.'
    },
    'typescript:hosting:entry:modern-lazy-sse-upgrade': {
        source: 'sdk',
        behavior:
            'On the default response mode, a modern (2026-07-28) request exchange over a createMcpHandler endpoint is answered as a single JSON body when the handler emits nothing before its result, and upgrades to an SSE stream when the handler emits related notifications mid-call: the response content-type becomes text/event-stream and the frames carry the notifications in emission order with the terminal result as the last frame.',
        transports: ['entryModern'],
        addedInSpecVersion: '2026-07-28',
        note: 'Runs on the entryModern arm; the typed calls go through the wired negotiating client and the response shape (status, content-type, SSE frame order) is asserted on the arm-recorded HTTP exchanges.'
    },
    'typescript:hosting:entry:modern-response-mode': {
        source: 'sdk',
        behavior:
            'The createMcpHandler responseMode option shapes modern (2026-07-28) request exchanges end to end: "sse" answers over an SSE stream even when the handler emits nothing before its result, and "json" answers with a single JSON body whose only payload is the terminal result — mid-call notifications are dropped, not buffered.',
        transports: ['entryModern'],
        addedInSpecVersion: '2026-07-28',
        note: "Runs on the entryModern arm; the body wires one harness-hosted endpoint per responseMode value via wire()'s entry.responseMode option and asserts the response shape on the arm-recorded HTTP exchanges."
    },

    // v2 features: dual-era HTTP entry — HTTP request mechanics on the harness-hosted entry
    // (entry-side siblings of the hosting:http / hosting:stateless families, which hand-host the
    // server transport themselves and so never reach createMcpHandler when given an entry arm).

    'typescript:hosting:entry:method-405': {
        source: 'sdk',
        behavior:
            'A non-POST HTTP method (GET, DELETE, PUT, PATCH) on a createMcpHandler endpoint is answered 405 with `Allow: POST` and a JSON-RPC Method-not-allowed body on both legs: the stateless legacy fallback rejects every non-POST method, and the modern-only strict path rejects body-less non-POST traffic via the modern-only-method-not-allowed cell.',
        transports: ['entryStateless', 'entryModern'],
        note: 'Runs on the createMcpHandler entry arms; each non-POST method is sent through wired.fetch so the HTTP status and body are observed directly. The status, the `Allow` header and the JSON-RPC error shape are pinned.'
    },
    'typescript:hosting:entry:parse-error-400': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#sending-messages-to-the-server',
        behavior:
            'A POST whose body is not valid JSON is answered 400 by a createMcpHandler endpoint on both legs, with a JSON-RPC Parse-error (-32700) body: the entry classifier reads no envelope claim from a non-JSON body, so the stateless legacy fallback delegates the parse error and the modern-only strict path emits it itself.',
        transports: ['entryStateless', 'entryModern'],
        note: 'Runs on the createMcpHandler entry arms; the malformed body is POSTed through wired.fetch so the HTTP status and JSON-RPC error code are observed directly.'
    },
    'typescript:hosting:entry:tool-missing-capability-400': {
        source: 'https://modelcontextprotocol.io/specification/draft/basic#_meta',
        behavior:
            'A tool that throws MissingRequiredClientCapabilityError is answered HTTP 400 by a createMcpHandler endpoint on a 2026-07-28 request, with the -32021 JSON-RPC error and its requiredCapabilities as the body.',
        transports: ['entryModern'],
        note: 'The spec ties the 400 to the 2026-07-28 error; the status is read through wired.fetch. A response whose stream is already open keeps its 200 and carries the error in-stream.'
    },
    'typescript:hosting:entry:legacy-accept-406': {
        source: 'sdk',
        behavior:
            "A 2025-era POST whose Accept header does not allow both application/json and text/event-stream is answered 406 by a createMcpHandler endpoint's stateless legacy slot (the legacy fallback delegates to the streamable HTTP server transport, whose Accept negotiation is unchanged).",
        transports: ['entryStateless'],
        removedInSpecVersion: '2026-07-28',
        note: 'Runs on the entryStateless arm and is bounded to the 2025-11-25 axis: Accept negotiation is enforced by the legacy server transport the fallback delegates to, not by the modern per-request path. The probes are POSTed through wired.fetch so the 406 is observed directly.'
    },
    'typescript:hosting:entry:legacy-content-type-415': {
        source: 'sdk',
        behavior:
            "A 2025-era POST whose Content-Type is not application/json is answered 415 by a createMcpHandler endpoint's stateless legacy slot (the legacy fallback delegates to the streamable HTTP server transport, whose Content-Type validation is unchanged).",
        transports: ['entryStateless'],
        removedInSpecVersion: '2026-07-28',
        note: 'Runs on the entryStateless arm and is bounded to the 2025-11-25 axis: Content-Type validation is enforced by the legacy server transport the fallback delegates to. The entry classifier reads the body before that delegate runs, so a body that happens to be valid JSON is still rejected on Content-Type alone.'
    },
    'typescript:hosting:entry:legacy-protocol-version-header-400': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#protocol-version-header',
        behavior:
            "A 2025-era POST carrying an MCP-Protocol-Version header naming an unknown revision is answered 400 by a createMcpHandler endpoint's stateless legacy slot, with the response body naming the supported version(s).",
        transports: ['entryStateless'],
        removedInSpecVersion: '2026-07-28',
        note: 'Runs on the entryStateless arm and is bounded to the 2025-11-25 axis: the protocol-version header check is enforced by the legacy server transport the fallback delegates to. Header/body cross-checks on the modern path are pinned by the entry std-header rows; this row pins only that a non-modern unsupported header still surfaces as 400 through the fallback.'
    },
    'typescript:hosting:entry:legacy-protocol-version-default': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#protocol-version-header',
        behavior:
            "A 2025-era POST without an MCP-Protocol-Version header is served by a createMcpHandler endpoint's stateless legacy slot under the assumed default protocol version (2025-03-26): a tools/list round-trips without the header.",
        transports: ['entryStateless'],
        removedInSpecVersion: '2026-07-28',
        note: 'Runs on the entryStateless arm and is bounded to the 2025-11-25 axis. The probe is POSTed through wired.fetch with only Accept and Content-Type headers so the default-version path is the one exercised.'
    },
    'typescript:hosting:entry:no-session-id': {
        source: 'sdk',
        behavior:
            'A createMcpHandler endpoint emits no Mcp-Session-Id response header on either leg: the stateless legacy fallback hosts a sessionless server transport per request, and the modern per-request path has no session at all — every recorded exchange of a connect-then-tools/call round trip carries no session header.',
        transports: ['entryStateless', 'entryModern'],
        note: "Runs on the createMcpHandler entry arms; asserted on the arm-recorded httpLog response clones. The entry's BYO sessionful composition is the only way to issue a session id and is pinned by typescript:hosting:entry:byo-sessionful-legacy."
    },
    'typescript:hosting:entry:ctx-http-req-headers': {
        source: 'sdk',
        behavior:
            "A custom HTTP header set on the StreamableHTTP client transport reaches a tool handler's ctx.http.req as Fetch Headers when the server is hosted by createMcpHandler, on both legs: the stateless legacy fallback and the modern per-request path each thread the original Request through to handler context.",
        transports: ['entryStateless', 'entryModern'],
        note: "The body hosts createMcpHandler itself (the wire() entry arm builds the client transport without a custom-header hook) and the matrix arm selects the legacy posture and client pin: entryStateless drives a plain client through legacy: 'stateless', entryModern drives a 2026-07-28-pinned client through legacy: 'reject'."
    },

    // v2 features: dual-era HTTP entry — bearer auth composed in front of createMcpHandler
    // (entry-side siblings of the hosting:auth family, which hand-hosts an Express stack and so
    // never reaches createMcpHandler when given an entry arm). The SDK does not enforce endpoint
    // authentication on either era — bearer/OAuth auth is deployer-composed middleware in front of
    // whichever handler is mounted, and the entry passes a verified AuthInfo through unchanged.

    'typescript:hosting:entry:auth:missing-401': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization#error-handling',
        behavior:
            'A bearer-protected createMcpHandler deployment — a user-composed verification gate in front of handler.fetch — answers a request without an Authorization header with 401 and a WWW-Authenticate challenge on both legs, and the entry is never reached for that request (no factory call).',
        transports: ['entryStateless', 'entryModern'],
        note: "The body hosts createMcpHandler itself behind the documented bearer-gate composition (verify the Authorization header, then call handler.fetch(request, { authInfo })); the matrix arm selects the legacy posture and client pin. The 401/WWW-Authenticate is the gate's own response — the entry performs no token verification — and the body asserts the gate composes correctly with both serving paths."
    },
    'typescript:hosting:entry:auth:authinfo-propagates': {
        source: 'sdk',
        behavior:
            "A verified AuthInfo handed to createMcpHandler.fetch(request, { authInfo }) reaches per-request handlers as ctx.http.authInfo unchanged on both legs, and the same AuthInfo is exposed on the factory's per-request context (McpRequestContext.authInfo) before the instance is built.",
        transports: ['entryStateless', 'entryModern'],
        note: 'The body hosts createMcpHandler itself behind the documented bearer-gate composition; the matrix arm selects the legacy posture and client pin. authInfo is strictly pass-through — the entry never derives it from request headers — so the cell pins delivery, not verification. The OAuth client flow that obtains the token is hosting-agnostic and is covered by the client-auth family; the dedicated client-completes-OAuth-then-negotiates-2026 journey rides the auth-package redo (M13.1) so it is targeted at the surviving auth surface.'
    },
    'typescript:hosting:entry:auth:insufficient-scope-403': {
        source: 'https://modelcontextprotocol.io/specification/draft/basic/authorization#scope-mismatch-handling',
        behavior:
            'A bearer-protected createMcpHandler deployment whose gate enforces a per-operation scope (deriving the operation from the standard Mcp-Method/Mcp-Name request headers on the modern leg) answers an under-scoped request with 403 and a WWW-Authenticate insufficient_scope challenge naming the required scope, without the entry ever being reached for that request.',
        transports: ['entryStateless', 'entryModern'],
        note: 'The body hosts createMcpHandler behind a per-operation scoped bearer gate; the matrix arm selects the legacy posture and client pin. On the legacy leg the gate falls back to a single required scope (no Mcp-Name header). The cell pins the documented RS-side composition that the client-auth:stepup family drives from the client side.'
    },

    'typescript:transport:stdio:dual-era-serving': {
        source: 'sdk',
        behavior:
            'A stdio server hosted by the connection-pinned serveStdio entry serves a plain 2025 client via initialize and an auto-negotiating client on 2026-07-28 via server/discover, each on its own connection against the same factory, over a real child-process pipe.',
        transports: ['stdio'],
        note: 'Dual-era stdio serving is exercised against a real spawned child process (fixtures/dual-era-stdio-server.ts), so the matrix transport arg is ignored and the requirement lists stdio only; the spec-version axis selects which client opens the connection.'
    },
    'custom-methods:server-handler:roundtrip': {
        source: 'sdk',
        behavior:
            "A server handler registered with setRequestHandler('<vendor>/method', { params, result }, handler) for a non-spec method receives schema-validated params and its return value is delivered to a client calling request() with the matching result schema."
    },
    'custom-methods:client-handler:roundtrip': {
        source: 'sdk',
        behavior:
            "A client handler registered with setRequestHandler('<vendor>/method', { params, result }, handler) for a non-spec method serves requests sent by the server via request() with the matching result schema.",
        transports: STATEFUL_TRANSPORTS,
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'custom-methods:params-validation-error': {
        source: 'sdk',
        behavior:
            'A non-spec request whose params fail the params schema given at setRequestHandler() is answered with JSON-RPC -32602 and the handler is not invoked.'
    },
    'custom-methods:notification-handler': {
        source: 'sdk',
        behavior:
            'A notification handler registered for a non-spec method with a params schema receives schema-validated custom notifications sent by the remote side.',
        transports: [...STATEFUL_TRANSPORTS, 'entryStateless', 'entryModern'],
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these. The createMcpHandler entry arms are included: the server→client heartbeats are emitted during the tools/call exchange (ctx.mcpReq.notify) and observed after it completes, and the client→server heartbeat is a plain notification handled by the per-request instance, so the entry arms serve the body on both eras.'
    },
    'typescript:method-string-handlers:result-type-inference': {
        entryExclusions: [{ arm: 'entryModern', reason: 'method-not-in-modern-registry' }],
        source: 'sdk',
        behavior:
            'client.request() called with a spec method string and no result schema resolves with the result already parsed and validated for that method (ResultTypeMap inference), e.g. tools/list yields a usable tools array without passing a schema.'
    },
    'protocol:result-validation:invalid-result-sdkerror': {
        source: 'sdk',
        behavior:
            'A response whose result does not conform to the expected result schema causes the requesting side to reject with SdkError code InvalidResult instead of resolving with the malformed result.'
    },
    'mcpserver:context:log-from-handler': {
        source: 'sdk',
        behavior:
            'ctx.mcpReq.log() inside a registered tool handler emits a notifications/message logging notification that the client receives while the call is in flight.',
        transports: [...STATEFUL_TRANSPORTS, 'entryStateless', 'entryModern'],
        note: 'Emitted request-related, so on per-request hosting (createMcpHandler, either era) the notification rides the in-flight exchange like progress; the streamableHttpStateless arm has no per-request stream visible to the body and stays restricted.'
    },
    'mcpserver:context:elicit-from-handler': {
        source: 'sdk',
        behavior:
            "ctx.mcpReq.elicitInput() inside a tool handler sends elicitation/create to the client and resolves with the client's ElicitResult, which the handler can fold into its tool result.",
        transports: STATEFUL_TRANSPORTS,
        removedInSpecVersion: '2026-07-28',
        supersededBy: 'elicitation:mrtr:form:basic',
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'mcpserver:context:sampling-from-handler': {
        source: 'sdk',
        behavior:
            "ctx.mcpReq.requestSampling() inside a tool handler sends sampling/createMessage to the client and resolves with the client's CreateMessageResult.",
        transports: STATEFUL_TRANSPORTS,
        removedInSpecVersion: '2026-07-28',
        supersededBy: 'sampling:mrtr:create:basic',
        note: 'Stateless hosting creates a fresh server per request and has no standalone GET stream, so there is no server→client channel to deliver/observe these.'
    },
    'hosting:context:web-request-headers': {
        source: 'sdk',
        behavior:
            "Under HTTP hosting, a request handler's ctx.http.req exposes the incoming HTTP request's headers as Fetch Headers, so a custom header sent by the client transport is readable inside the handler.",
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting layer; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'errors:timeout:sdkerror-request-timeout': {
        source: 'sdk',
        behavior:
            'A request that exceeds its timeout option rejects with an SdkError whose code is RequestTimeout, and the rejection carries the timeout details rather than a generic Error.'
    },
    'errors:capability:sdkerror-capability-not-supported': {
        source: 'sdk',
        behavior:
            'Invoking an operation whose capability the remote side did not declare rejects locally with an SdkError whose code is CapabilityNotSupported (no request is sent).',
        transports: STATEFUL_TRANSPORTS,
        note: 'The clearest probe is a server→client operation (createMessage without client sampling capability), which needs a live server instance bound to the session.'
    },
    'errors:wire:protocolerror-invalid-params': {
        source: 'sdk',
        behavior:
            'A JSON-RPC error response surfaces on the requesting side as a ProtocolError carrying the wire error code (e.g. -32602) and message, distinguishable from SDK-side SdkErrors.'
    },
    'typescript:errors:notification-handler:cause': {
        source: 'sdk',
        behavior: 'An error thrown by a notification handler reaches onerror as the cause of the reported error.'
    },
    'errors:http:sdkhttperror-status': {
        source: 'sdk',
        behavior:
            'An HTTP-level failure from the server endpoint (non-2xx response that is not an auth retry) surfaces on the client as an SdkHttpError exposing the HTTP status code via .status.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting layer; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-auth:oauth-error:consolidated-class': {
        source: 'sdk',
        behavior:
            'OAuth error responses surface as OAuthError instances carrying a machine-readable OAuthErrorCode (e.g. invalid_grant, invalid_token) instead of the per-code subclasses removed in v2.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP auth layer against a mock authorization server; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-auth:authprovider:token-attached': {
        source: 'sdk',
        behavior:
            'An AuthProvider supplied to StreamableHTTPClientTransport has token() called before each request and the returned token is attached as an Authorization: Bearer header on the HTTP requests.',
        transports: ['streamableHttp'],
        note: "This exercises the HTTP client transport's auth hook; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs."
    },
    'client-auth:authprovider:token-overrides-requestinit': {
        source: 'sdk',
        behavior:
            'When an AuthProvider yields a token, the Authorization header the transport derives from it takes precedence over a same-named header configured in requestInit.headers on every HTTP request, so a stale static credential falls back to the provider token; other configured headers still pass through.',
        transports: ['streamableHttp'],
        note: "This exercises the HTTP client transport's header merge order (#2208); the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs."
    },
    'client-auth:authprovider:onunauthorized-retry': {
        source: 'sdk',
        behavior:
            'When the server answers 401, the transport awaits AuthProvider.onUnauthorized() and retries the request once with the refreshed token; a second 401 on that retry rejects with SdkHttpError (ClientHttpAuthentication), while a provider without onUnauthorized surfaces the 401 as UnauthorizedError.',
        transports: ['streamableHttp'],
        note: "This exercises the HTTP client transport's auth hook; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs."
    },
    'client-auth:authprovider:oauth-provider-adapted': {
        source: 'sdk',
        behavior:
            'Passing a full OAuthClientProvider as authProvider still works: the transport adapts it internally and attaches its access token as the bearer token on requests.',
        transports: ['streamableHttp'],
        note: "This exercises the HTTP client transport's auth hook; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs."
    },
    'client-transport:http:reconnection-scheduler': {
        source: 'sdk',
        behavior:
            'A reconnectionScheduler supplied to StreamableHTTPClientTransport is invoked with (reconnect, delay, attemptCount) when an SSE stream drops, and invoking the provided reconnect callback re-establishes the stream (replacing the default backoff timer).',
        transports: ['streamableHttp'],
        note: "This exercises the HTTP client transport's reconnection path; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs."
    },
    'lifecycle:version:custom-supported-versions': {
        entryExclusions: [{ arm: 'entryModern', reason: 'asserts-legacy-handshake' }],
        source: 'sdk',
        behavior:
            'supportedProtocolVersions passed in Client/Server options overrides the negotiation list: a client requesting a version the server supports gets that version back, and both sides report the negotiated version after connect.'
    },
    'lifecycle:version:no-overlap-rejects': {
        entryExclusions: [{ arm: 'entryModern', reason: 'asserts-legacy-handshake' }],
        source: 'sdk',
        behavior:
            "When the server's negotiated protocol version is not in the client's supportedProtocolVersions list, client.connect() rejects and the connection is not established."
    },
    'lifecycle:capability:list-empty-when-not-advertised': {
        source: 'sdk',
        behavior:
            'Client.listTools(), listPrompts(), listResources() and listResourceTemplates() resolve with empty result lists, without sending a request, when the server did not advertise the corresponding capability.'
    },
    'lifecycle:capability:strict-mode-throws': {
        source: 'sdk',
        behavior:
            'With enforceStrictCapabilities: true, calling a list method for a capability the server did not advertise rejects with a capability error instead of resolving empty.'
    },
    // Consumer-contract additions (sourced from real SDK dependents)
    'client-transport:http:error-status-code': {
        source: 'sdk',
        behavior:
            'When a Streamable HTTP POST or connect receives a non-OK response, the transport rejects with an SdkHttpError whose .status property is the HTTP status code so callers can branch on 401/403/404/4xx.',
        transports: ['streamableHttp'],
        note: 'This exercises the Streamable HTTP client transport directly; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'typescript:protocol:error:not-connected': {
        source: 'sdk',
        behavior:
            "Calling a request method on a Client whose transport is closed or never connected rejects with an Error containing 'Not connected', and client.transport is undefined before connect and after close.",
        knownFailures: [
            {
                note: "changed in v2: capability-lenient list methods resolve with an empty result before connect instead of rejecting 'Not connected'; the after-close rejection still behaves as required."
            }
        ]
    },
    'typescript:client-transport:http:session-id-property': {
        source: 'sdk',
        behavior:
            'StreamableHTTPClientTransport exposes the negotiated session id via a readable .sessionId property after initialization so consumers can persist and display it.',
        transports: ['streamableHttp'],
        note: 'This exercises the Streamable HTTP client transport directly; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'typescript:client-transport:http:session-id-option': {
        source: 'sdk',
        behavior:
            'A sessionId passed to the StreamableHTTPClientTransport constructor is sent as the Mcp-Session-Id header from the first request onwards.',
        transports: ['streamableHttp'],
        note: 'This exercises the Streamable HTTP client transport directly; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-transport:http:reconnect-failure-onerror': {
        source: 'sdk',
        behavior:
            'When the SSE stream drops and automatic reconnection ultimately fails, the failure is delivered to the transport onerror callback rather than throwing out of an unrelated request.',
        transports: ['streamableHttp'],
        note: 'This exercises the Streamable HTTP client transport directly; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'transport:standalone:raw-relay': {
        entryExclusions: [
            {
                reason: 'drives-transport-directly',
                note: 'The body builds and hosts its own raw transports per matrix arm; an entry cell would re-run the streamable HTTP relay without exercising the entry.'
            }
        ],
        source: 'sdk',
        behavior:
            'Client and server transports can be driven directly (start/send/onmessage/onclose/onerror) without wrapping them in a Client or Server, supporting message-relay proxies.',
        note: 'Against real SDK servers the relayed initialize negotiates per initialize semantics: a 2026-era request is answered with the latest legacy version, since 2026-era revisions are never negotiated via initialize.'
    },
    'transport:custom:client-connect': {
        source: 'sdk',
        behavior:
            'Client.connect accepts any consumer-implemented object satisfying the Transport interface and completes the handshake over it.',
        transports: ['inMemory'],
        note: 'The test supplies its own custom Transport implementation, so the matrix transport arg is ignored; it runs as a single inMemory-labelled cell to avoid duplicate runs. On 2026-era cells the handshake is the server/discover negotiation (opted into via versionNegotiation); on 2025-era cells it is the plain initialize exchange.'
    },
    'protocol:transport-callbacks:wrappable-after-connect': {
        source: 'sdk',
        behavior:
            'Consumers can wrap or replace transport.onmessage/onclose/onerror after Client.connect without breaking protocol dispatch, because the Protocol layer assigns its handlers at connect time and tolerates chaining.'
    },
    'transport:stdio:pre-started-tolerated': {
        source: 'sdk',
        behavior:
            'Client.connect succeeds (or fails with a recognizable already-started error that consumers can ignore) when the StdioClientTransport was started before being passed to connect.',
        transports: ['stdio'],
        note: 'Spawn-based test against the real StdioClientTransport child process; only meaningful on stdio.'
    },
    'client-auth:auth-helper:result-values': {
        source: 'sdk',
        behavior:
            "The auth() helper resolves to the literal string 'REDIRECT' when user authorization is required and 'AUTHORIZED' when tokens were obtained, and consumers branch on these exact values.",
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting/auth layer; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-auth:refresh:typed-errors': {
        source: 'sdk',
        behavior:
            'Token refresh and authorization-code exchange failures surface as typed OAuth error classes (e.g. InvalidGrantError, InvalidClientError, ServerError) so consumers can decide between re-auth and hard failure.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting/auth layer; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.',
        knownFailures: [
            {
                note: 'changed in v2: the per-code OAuth error subclasses were consolidated into the single OAuthError class (carrying the machine-readable code), so refresh and exchange rejections are OAuthError rather than InvalidGrantError, InvalidClientError, ServerError, etc.'
            }
        ]
    },
    'client-auth:no-tokens:no-auth-header': {
        source: 'sdk',
        behavior:
            "When the OAuth provider's tokens() returns undefined the transport sends no Authorization header and the resulting 401 re-enters the auth flow, and a token response without refresh_token leads back to a full authorization-code flow on expiry rather than a refresh attempt.",
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting/auth layer; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'client-transport:sse:401-unauthorized-code': {
        source: 'sdk',
        behavior:
            'The legacy SSEClientTransport surfaces a 401 response as an SseError with code === 401 (and supports finishAuth) with the same auth-retry semantics as the Streamable HTTP transport.',
        transports: ['streamableHttp'],
        note: 'This exercises the legacy SSE client transport against an in-process fixture; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    'mcpserver:tool:metadata-roundtrip': {
        source: 'sdk',
        behavior:
            'Tool metadata supplied to registerTool (title, annotations, _meta, icons) is returned verbatim in tools/list results to connected clients.'
    },
    'hosting:session:lifecycle-callbacks': {
        source: 'sdk',
        behavior:
            'StreamableHTTPServerTransport invokes onsessioninitialized with the new session id after initialization and onsessionclosed when the client issues DELETE, allowing hosts to maintain a session-to-transport map.',
        transports: ['streamableHttp'],
        note: 'This exercises the HTTP hosting layer and session management; the matrix transport arg is ignored, so it runs as a single streamableHttp-labelled cell to avoid duplicate runs.'
    },
    // SEP-2243 request-metadata headers (protocol revision 2026-07-28)
    'sep-2243:param-header:roundtrip': {
        source: 'https://modelcontextprotocol.io/specification/draft/basic/transports/streamable-http#custom-headers-from-tool-parameters',
        behavior:
            'A tools/call to a tool whose inputSchema declares an x-mcp-header property carries the corresponding Mcp-Param-{Name} HTTP header on the wire, encoded per the SEP-2243 value-encoding rules, and the call completes successfully against a validating server.',
        transports: ['entryModern'],
        addedInSpecVersion: '2026-07-28',
        note: 'Runs on the entryModern arm; the Mcp-Param-{Name} header is asserted on the arm-recorded HTTP request headers and the encoded value is checked against the SEP-2243 codec.'
    },
    'sep-2243:std-header:mismatch-rejected': {
        source: 'https://modelcontextprotocol.io/specification/draft/basic/transports/streamable-http#standard-request-headers',
        behavior:
            'A 2026-07-28 request whose Mcp-Method header disagrees with the JSON-RPC method in the body is rejected by the createMcpHandler entry with HTTP 400 carrying a JSON-RPC error with the SEP-2243 HeaderMismatch code.',
        transports: ['entryModern'],
        addedInSpecVersion: '2026-07-28',
        note: 'Runs on the entryModern arm; the body POSTs a raw envelope-carrying tools/call with an Mcp-Method: tools/list header through wired.fetch and asserts the 400 status and the HeaderMismatch error code on the response bytes.'
    },
    // Multi round-trip requests (SEP-2322, protocol revision 2026-07-28)
    'typescript:mrtr:tools-call:write-once-roundtrip': {
        source: 'https://modelcontextprotocol.io/specification/draft/basic/patterns/mrtr',
        behavior:
            'A write-once tool that returns inputRequired() on a 2026-07-28 connection is fulfilled by the client auto-fulfilment driver: the registered elicitation handler answers the embedded request, and the original call is retried with a fresh request id, a byte-exact requestState echo, and the collected inputResponses, completing as a plain CallToolResult.',
        addedInSpecVersion: '2026-07-28',
        transports: ['entryModern'],
        note: 'Runs on the entryModern arm; the input_required wire shape, the fresh request id, and the byte-exact requestState echo are asserted on the arm-recorded HTTP exchanges.'
    },
    'typescript:mrtr:input-responses:proto-key': {
        source: 'sdk',
        behavior: 'The response to an input request keyed __proto__ reaches the handler under that key, like any other key.',
        addedInSpecVersion: '2026-07-28',
        transports: ['entryModern'],
        note: 'Runs on the entryModern arm, where the client sends inputResponses on the retried request.'
    },
    'typescript:mrtr:push-api:loud-fail-2026': {
        source: 'https://modelcontextprotocol.io/specification/draft/basic/patterns/mrtr',
        behavior:
            'The push-style server→client APIs (e.g. ctx.mcpReq.elicitInput) on a 2026-07-28 request fail with a typed local error before any wire traffic; in a tool handler the error surfaces as an isError result whose text steers to inputRequired(...).',
        addedInSpecVersion: '2026-07-28',
        transports: ['entryModern'],
        note: 'Runs on the entryModern arm; the absence of any server→client request on the wire is asserted on the arm-recorded HTTP bytes.'
    },
    'typescript:mrtr:url-elicitation:no-32042-on-2026': {
        source: 'https://modelcontextprotocol.io/specification/draft/basic/patterns/mrtr',
        behavior:
            'URL-mode elicitation rides the multi-round-trip flow on the 2026-07-28 era: a tool handler that returns inputRequired.elicitUrl(...) embeds a URL-mode elicitation/create in an input_required result (capability-gated by -32021 on elicitation.url), the registered elicitation handler fulfils it, the retried call completes, and the urlElicitationRequired error code (-32042) never appears on the wire.',
        addedInSpecVersion: '2026-07-28',
        transports: ['entryModern'],
        supersedes: ['mcpserver:tool:url-elicitation-error', 'elicitation:url:required-error'],
        note: 'Runs on the entryModern arm; the input_required wire shape and the absence of -32042 anywhere in the exchange are asserted on the arm-recorded HTTP bytes.'
    },
    'typescript:mrtr:rounds-cap': {
        source: 'sdk',
        behavior:
            'The client auto-fulfilment driver is bounded: when a server keeps answering input_required, the call fails with the typed InputRequiredRoundsExceeded error (carrying the last input_required payload) once the configurable inputRequired.maxRounds cap is exhausted, instead of looping forever.',
        addedInSpecVersion: '2026-07-28',
        transports: ['entryModern'],
        note: 'Runs on the entryModern arm so the round count can be asserted directly on the arm-recorded HTTP exchanges.'
    },
    'typescript:mrtr:legacy-32042-freeze': {
        source: 'sdk',
        behavior:
            'On 2025-era serving, a UrlElicitationRequiredError thrown by a tool handler still reaches the client as the exact urlElicitationRequired protocol error: code -32042 with data.elicitations carrying the URL-mode elicitation params, byte-identical to the pre-multi-round-trip behavior.',
        removedInSpecVersion: '2026-07-28',
        note: 'Bounded to the 2025-11-25 axis: this is the freeze cell pinning that the 2026-07-28 era guard leaves the deployed -32042 surface untouched on legacy serving.'
    },
    'typescript:mrtr:legacy-shim:write-once-on-2025': {
        source: 'sdk',
        behavior:
            'A write-once tool that returns inputRequired() is served to a 2025-era connection by the legacy shim: the embedded request goes out as a REAL server→client elicitation/create over the live session, the client answers it through its registered handler, the handler is re-entered with the collected inputResponses and the byte-exact requestState echo, and the originating call completes as a plain CallToolResult — no era branch in the handler.',
        transports: STATEFUL_TRANSPORTS,
        removedInSpecVersion: '2026-07-28',
        note: 'Bounded to the 2025-11-25 axis (modern-era requests never reach the shim — the client auto-fulfilment driver serves them; see typescript:mrtr:tools-call:write-once-roundtrip). Restricted to stateful arms: the per-request entry has no server→client back-channel, where the shim degrades to its clean capability refusal.'
    },
    // Legacy SSE
    'transport:sse:server-transport': {
        source: 'sdk',
        behavior:
            'The SDK provides a server-side legacy HTTP+SSE transport so existing SSE deployments can be hosted on SDK components alone.',
        transports: ['sse'],
        note: 'This asserts the availability of the server half of the legacy SSE transport (SSEServerTransport from @modelcontextprotocol/server-legacy/sse); the matrix transport arg is ignored, so it runs as a single sse-labelled cell.'
    },
    'subscriptions:listen:ack-first-stamped': {
        source: 'https://modelcontextprotocol.io/specification/draft/basic/patterns/subscriptions#acknowledgment',
        behavior:
            "notifications/subscriptions/acknowledged is the first message on a subscriptions/listen stream and carries the listen request's JSON-RPC id verbatim under the io.modelcontextprotocol/subscriptionId _meta key, plus the honored subset of the requested filter.",
        addedInSpecVersion: '2026-07-28',
        transports: ['entryModern'],
        note: 'Hosted by the test body via createMcpHandler so it can publish via handler.notify.'
    },
    'subscriptions:listen:per-stream-filter': {
        source: 'https://modelcontextprotocol.io/specification/draft/basic/patterns/subscriptions#notification-filter',
        behavior:
            'A subscriptions/listen stream receives only the notification types its filter explicitly requested; an un-requested type is provably never delivered. Change notifications dispatch to the existing setNotificationHandler registrations.',
        addedInSpecVersion: '2026-07-28',
        transports: ['entryModern'],
        note: 'Hosted by the test body via createMcpHandler so it can publish via handler.notify.'
    },
    'subscriptions:listen:honored-filter-narrows-to-advertised': {
        source: 'https://modelcontextprotocol.io/specification/draft/basic/patterns/subscriptions#acknowledgment',
        behavior:
            "The acknowledged filter on a subscriptions/listen stream is the requested set narrowed against the server's declared listChanged/subscribe capability bits — a requested type the server does not advertise is dropped from honoredFilter and is never delivered.",
        addedInSpecVersion: '2026-07-28',
        transports: ['entryModern'],
        note: 'Hosted by the test body via createMcpHandler so it can publish via handler.notify. A stdio e2e of the modern listen path is not yet feasible without harness changes (the e2e stdio arms wire the standard child-process StdioServerTransport, not the serveStdio entry); stdio narrowing is covered at unit level in serveStdioListen.test.ts.'
    },
    'subscriptions:listen:capacity-guard': {
        source: 'sdk',
        behavior:
            "A subscriptions/listen request is refused with -32603 'Subscription limit reached' (in-band on HTTP 200, before the ack) when the configured maxSubscriptions is reached.",
        addedInSpecVersion: '2026-07-28',
        transports: ['entryModern'],
        note: 'Hosted by the test body via createMcpHandler with maxSubscriptions: 1.'
    },
    'subscriptions:listen:graceful-close': {
        source: 'https://modelcontextprotocol.io/specification/draft/basic/patterns/subscriptions#graceful-closure',
        behavior:
            "On a server-side graceful close, the server emits the empty subscriptions/listen JSON-RPC result (the SubscriptionsListenResult — _meta carries the subscriptionId stamp) before closing the stream; the client surfaces this on McpSubscription.closed as 'graceful' (distinct from a transport drop, which surfaces as 'remote').",
        addedInSpecVersion: '2026-07-28',
        transports: ['entryModern'],
        note: 'Hosted by the test body via createMcpHandler so it can call handler.close(). The stdio path is covered at unit level in serveStdioListen.test.ts.'
    },
    'typescript:subscriptions:listChanged-auto-open-modern': {
        source: 'sdk',
        behavior:
            'ClientOptions.listChanged auto-opens a subscriptions/listen stream on a modern connection — the filter is the intersection of the configured sub-options and the server-advertised listChanged capabilities (auto-open is skipped and autoOpenedSubscription stays undefined when the intersection is empty) — so the configured handlers fire on every published change. The auto-opened subscription is exposed for close.',
        addedInSpecVersion: '2026-07-28',
        transports: ['entryModern'],
        note: 'Hosted by the test body via createMcpHandler so it can publish via handler.notify.'
    },
    'typescript:subscriptions:listen:legacy-era-steer': {
        source: 'sdk',
        behavior:
            'On a 2025-era connection, Client.listen() throws a typed MethodNotSupportedByProtocolVersion error steering to resources/subscribe and ClientOptions.listChanged before any wire write (no transparent shim).',
        removedInSpecVersion: '2026-07-28',
        note: 'Runs on the 2025-era arms; the entryModern arm is bound out by the removedInSpecVersion.'
    },

    // 2026-era siblings of the push-style sampling/elicitation/roots round-trips: the 2025-shape
    // bodies push a server→client request; on the 2026-07-28 era the same spec behavior rides the
    // multi-round-trip flow (a handler returns inputRequired() and the client auto-fulfilment driver
    // dispatches the embedded request to the locally registered handler). Each row supersedes the
    // 2025-shape sibling(s) it covers.

    'sampling:mrtr:create:basic': {
        source: 'https://modelcontextprotocol.io/specification/draft/client/sampling#creating-messages',
        behavior:
            "An embedded sampling/createMessage request returned via inputRequired() from a tool handler is fulfilled by the client's sampling handler, and the handler's result (role, content, model, stopReason) reaches the retried tool handler in inputResponses.",
        addedInSpecVersion: '2026-07-28',
        transports: ['entryModern'],
        supersedes: ['sampling:create:basic', 'tools:call:sampling-roundtrip', 'mcpserver:context:sampling-from-handler'],
        note: 'Runs on the entryModern arm; the 2026 path for a server handler to obtain a sampling completion is inputRequired.createMessage(...) — the push-style server.createMessage / ctx.mcpReq.requestSampling APIs are era-gated to fail on this revision.'
    },
    'sampling:mrtr:create:model-preferences': {
        source: 'https://modelcontextprotocol.io/specification/draft/client/sampling#model-preferences',
        behavior:
            'The model preferences supplied in an embedded sampling/createMessage request (hints and the cost, speed, and intelligence priorities) reach the client sampling handler intact.',
        addedInSpecVersion: '2026-07-28',
        transports: ['entryModern'],
        supersedes: ['sampling:create:model-preferences'],
        note: 'Runs on the entryModern arm; the embedded request travels in an input_required result and the client driver dispatches it to the registered handler.'
    },
    'sampling:mrtr:create:system-prompt': {
        source: 'https://modelcontextprotocol.io/specification/draft/client/sampling#creating-messages',
        behavior: 'The system prompt supplied in an embedded sampling/createMessage request reaches the client sampling handler intact.',
        addedInSpecVersion: '2026-07-28',
        transports: ['entryModern'],
        supersedes: ['sampling:create:system-prompt'],
        note: 'Runs on the entryModern arm; the embedded request travels in an input_required result and the client driver dispatches it to the registered handler.'
    },
    'sampling:mrtr:create:include-context': {
        source: 'https://modelcontextprotocol.io/specification/draft/client/sampling#capabilities',
        behavior:
            'The includeContext value supplied in an embedded sampling/createMessage request reaches the client sampling handler intact.',
        addedInSpecVersion: '2026-07-28',
        transports: ['entryModern'],
        supersedes: ['sampling:create:include-context'],
        note: 'Runs on the entryModern arm; the embedded request travels in an input_required result and the client driver dispatches it to the registered handler.'
    },
    'elicitation:mrtr:form:basic': {
        source: 'https://modelcontextprotocol.io/specification/draft/client/elicitation#form-mode-elicitation-requests',
        behavior:
            "An embedded form-mode elicitation/create request returned via inputRequired() from a tool handler delivers the message and requested schema to the client's elicitation handler exactly as sent, and an accept response carrying the user's content reaches the retried tool handler in inputResponses.",
        addedInSpecVersion: '2026-07-28',
        transports: ['entryModern'],
        supersedes: [
            'elicitation:form:basic',
            'tools:call:elicitation-roundtrip',
            'mcpserver:context:elicit-from-handler',
            'elicitation:form:action:accept'
        ],
        note: 'Runs on the entryModern arm; the 2026 path for a server handler to obtain elicited input is inputRequired.elicit(...) — the push-style server.elicitInput / ctx.mcpReq.elicitInput APIs are era-gated to fail on this revision.'
    },
    'elicitation:mrtr:form:action:decline': {
        source: 'https://modelcontextprotocol.io/specification/draft/client/elicitation#response-actions',
        behavior:
            "An embedded form-mode elicitation answered with action 'decline' reaches the retried handler in inputResponses with no content; acceptedContent() returns undefined for it.",
        addedInSpecVersion: '2026-07-28',
        transports: ['entryModern'],
        supersedes: ['elicitation:form:action:decline'],
        note: 'Runs on the entryModern arm; the embedded request travels in an input_required result and the client driver dispatches it to the registered handler.'
    },
    'elicitation:mrtr:form:action:cancel': {
        source: 'https://modelcontextprotocol.io/specification/draft/client/elicitation#response-actions',
        behavior:
            "An embedded form-mode elicitation answered with action 'cancel' reaches the retried handler in inputResponses with no content; acceptedContent() returns undefined for it.",
        addedInSpecVersion: '2026-07-28',
        transports: ['entryModern'],
        supersedes: ['elicitation:form:action:cancel'],
        note: 'Runs on the entryModern arm; the embedded request travels in an input_required result and the client driver dispatches it to the registered handler.'
    },
    'elicitation:mrtr:form:schema:primitives': {
        source: 'https://modelcontextprotocol.io/specification/draft/client/elicitation#requested-schema',
        behavior:
            'Requested-schema fields on an embedded form-mode elicitation may be string (with format), number or integer, or boolean; they reach the client handler intact.',
        addedInSpecVersion: '2026-07-28',
        transports: ['entryModern'],
        supersedes: ['elicitation:form:schema:primitives'],
        note: 'Runs on the entryModern arm; the embedded request travels in an input_required result and the client driver dispatches it to the registered handler.'
    },
    'roots:mrtr:list:basic': {
        source: 'https://modelcontextprotocol.io/specification/draft/client/roots#listing-roots',
        behavior:
            "An embedded roots/list request returned via inputRequired() from a tool handler is fulfilled by the client's roots handler, and the returned roots (uri, name) reach the retried tool handler in inputResponses.",
        addedInSpecVersion: '2026-07-28',
        transports: ['entryModern'],
        supersedes: ['roots:list:basic'],
        note: 'Runs on the entryModern arm; the 2026 path for a server handler to obtain the client roots is inputRequired.listRoots() — the push-style server.listRoots() API is era-gated to fail on this revision.'
    },
    'roots:mrtr:list:empty': {
        source: 'https://modelcontextprotocol.io/specification/draft/client/roots#listing-roots',
        behavior:
            'An empty roots list returned by the client roots handler for an embedded roots/list request reaches the retried tool handler as such.',
        addedInSpecVersion: '2026-07-28',
        transports: ['entryModern'],
        supersedes: ['roots:list:empty'],
        note: 'Runs on the entryModern arm; the embedded request travels in an input_required result and the client driver dispatches it to the registered handler.'
    },

    // 2026-era siblings of the captured-instance list_changed publish rows: the 2025-shape bodies
    // publish by mutating the connected server instance; on the 2026-07-28 era the publication path
    // is handler.notify.* and delivery rides a subscriptions/listen stream. Each row supersedes the
    // 2025-shape sibling it covers.

    'tools:listen:list-changed': {
        source: 'https://modelcontextprotocol.io/specification/draft/server/tools#list-changed-notification',
        behavior:
            "A notifications/tools/list_changed published via handler.notify.toolsChanged() reaches a client whose subscriptions/listen stream requested toolsListChanged, and is dispatched to the client's registered notification handler.",
        addedInSpecVersion: '2026-07-28',
        transports: ['entryModern'],
        supersedes: ['tools:list-changed'],
        note: 'Hosted by the test body via createMcpHandler so it can publish via handler.notify; the 2026 publication path is the entry-level notifier, not mutation of a captured server instance.'
    },
    'resources:listen:list-changed': {
        source: 'https://modelcontextprotocol.io/specification/draft/server/resources#list-changed-notification',
        behavior:
            "A notifications/resources/list_changed published via handler.notify.resourcesChanged() reaches a client whose subscriptions/listen stream requested resourcesListChanged, and is dispatched to the client's registered notification handler.",
        addedInSpecVersion: '2026-07-28',
        transports: ['entryModern'],
        supersedes: ['resources:list-changed'],
        note: 'Hosted by the test body via createMcpHandler so it can publish via handler.notify; the 2026 publication path is the entry-level notifier, not mutation of a captured server instance.'
    },
    'prompts:listen:list-changed': {
        source: 'https://modelcontextprotocol.io/specification/draft/server/prompts#list-changed-notification',
        behavior:
            "A notifications/prompts/list_changed published via handler.notify.promptsChanged() reaches a client whose subscriptions/listen stream requested promptsListChanged, and is dispatched to the client's registered notification handler.",
        addedInSpecVersion: '2026-07-28',
        transports: ['entryModern'],
        supersedes: ['prompts:list-changed'],
        note: 'Hosted by the test body via createMcpHandler so it can publish via handler.notify; the 2026 publication path is the entry-level notifier, not mutation of a captured server instance.'
    },
    'client:listen:auto-refresh': {
        source: 'sdk',
        behavior:
            'A client configured with listChanged auto-refresh, on a modern connection, opens a subscriptions/listen stream and on each published change re-fetches the corresponding list and delivers the fresh result to its callback.',
        addedInSpecVersion: '2026-07-28',
        transports: ['entryModern'],
        supersedes: ['client:list-changed:auto-refresh'],
        note: 'Hosted by the test body via createMcpHandler so it can publish via handler.notify; the auto-opened subscription is the modern delivery path for ClientOptions.listChanged.'
    },

    // Skills extension (SEP-2640): specified against 2026-07-28; the SDK also serves it on 2025-11-25.

    'skills:capability:declared': {
        source: `${SKILLS_SPEC}L35-L65`,
        behavior:
            "A server serving skills declares extensions['io.modelcontextprotocol/skills'] next to the resources capability: { directoryRead: true } when the source implements directory reads, {} otherwise. SkillsClient.supported and .directoryRead reflect the declaration."
    },
    'skills:client:requires-declaration': {
        source: `${SKILLS_SPEC}L67`,
        behavior:
            'Against a server that does not declare the extension, SkillsClient sends no skills/* request and no resources/read: supported is false, list() returns an empty listing, and get() and read() throw CAPABILITY_NOT_SUPPORTED.'
    },
    'skills:resources:skill-md-listed': {
        source: `${SKILLS_SPEC}L122-L126`,
        behavior:
            "resources/list lists each skill's SKILL.md with name and description from its frontmatter, mimeType text/markdown and its byte size; supporting files are not listed."
    },
    'typescript:skills:resources:template': {
        source: 'sdk',
        behavior: 'The extension publishes exactly one resource template, <baseUri>{+path}, named io.modelcontextprotocol/skills.'
    },
    'typescript:skills:resources:app-resource-first': {
        source: 'sdk',
        behavior:
            'A fixed-URI resource the application registers on a server serving skills wins at its URI in resources/read, and is listed ahead of the skills in resources/list.'
    },
    'skills:list:entries': {
        source: `${SKILLS_SPEC}L139-L231`,
        behavior:
            'skills/list returns one entry per served skill: the URI of its SKILL.md, its frontmatter verbatim (fields beyond name and description included), and a complete resources array (the SKILL.md included), each file with a sha256 digest and its byte size. A catalog with no skills lists none, still declares the extension, and answers skills/get with -32602.'
    },
    'skills:list:pagination': {
        source: `${SKILLS_SPEC}L352`,
        behavior:
            'skills/list pages by cursor: SkillsClient.list() walks every page and returns all entries in order, list({ cursor }) returns that one page with its nextCursor, and an entry is never split across pages.'
    },
    'skills:list:invalid-cursor': {
        source: 'https://modelcontextprotocol.io/specification/2025-11-25/server/utilities/pagination#error-handling',
        behavior: 'skills/list with a cursor the server did not issue fails with -32602 (Invalid params).'
    },
    'skills:list:nested': {
        source: `${SKILLS_SPEC}L137`,
        behavior:
            "A skill nested inside another has its own flat skills/list entry, and the enclosing skill's resources also list the nested skill's files."
    },
    'typescript:skills:catalog:limits': {
        source: `${SKILLS_SPEC}L243`,
        behavior:
            'A skill over the catalog limits (SkillCatalogOptions.limits) is still served, with a warning naming it; with strict: true, loading the catalog throws SkillCatalogError instead.',
        transports: ['inMemory'],
        note: "load-time behaviour; the transport plays no part. The spec says servers SHOULD NOT serve a skill over the limits; serving it with a warning by default is this SDK's choice"
    },
    'skills:get:entry': {
        source: `${SKILLS_SPEC}L395-L456`,
        behavior: 'skills/get for a SKILL.md URI returns the same entry skills/list returns for that skill.'
    },
    'skills:get:unlisted': {
        source: `${SKILLS_SPEC}L351`,
        behavior:
            'A server answers skills/get for a skill its listing leaves out, and the host loads that skill from its URI alone: skills/get, then a verified read.'
    },
    'skills:get:unknown': {
        source: `${SKILLS_SPEC}L449`,
        behavior: 'skills/get for a URI that names no served skill fails with -32602 (Invalid params), and the message names the URI.'
    },
    'skills:errors:internal': {
        source: `${SKILLS_SPEC}L879`,
        behavior:
            'A skill source that answers skills/get with another skill, or with an invalid entry, makes the server fail the request with -32603 (Internal error).'
    },
    'skills:read:relative': {
        source: `${SKILLS_SPEC}L474`,
        behavior:
            "SkillsClient.read(entry) returns the skill's SKILL.md, its frontmatter equal to the entry's and the markdown body after it; read(entry, ref) resolves a relative ref against the skill root (under an organisational prefix, for names with a space or non-ASCII letters, with ./ and a #fragment ignored), and each file is verified."
    },
    'skills:read:binary': {
        source: `${SKILLS_SPEC}L478`,
        behavior:
            'A binary skill file arrives as a base64 blob, and SkillsClient.read returns its exact bytes, verified against the digest.'
    },
    'skills:read:unknown-file': {
        source: `${SKILLS_SPEC}L878`,
        behavior: 'resources/read of a skill URI the server does not serve fails with -32602 (Invalid params).'
    },
    'skills:read:directory-uri': {
        source: `${SKILLS_SPEC}L878`,
        behavior: 'resources/read of a skill directory URI fails with -32602 (Invalid params), and the message says it is a directory.'
    },
    'skills:verify:size': {
        source: `${SKILLS_SPEC}L229`,
        behavior:
            "A skill file whose byte length differs from the entry's size fails verification: SkillsClient.read throws SkillVerificationError with reason size and returns no content."
    },
    'skills:verify:digest': {
        source: `${SKILLS_SPEC}L482-L483`,
        behavior:
            "A skill file of the listed size whose bytes do not match the entry's digest fails verification: SkillsClient.read throws SkillVerificationError with reason digest."
    },
    'skills:verify:frontmatter': {
        source: `${SKILLS_SPEC}L496-L497`,
        behavior:
            "A SKILL.md whose bytes match the entry's digest but whose frontmatter differs from the entry's frontmatter fails verification: SkillsClient.read throws SkillVerificationError with reason frontmatter, naming the differing field."
    },
    'skills:verify:unlisted': {
        source: `${SKILLS_SPEC}L491-L492`,
        behavior:
            "SkillsClient.read refuses a file the held entry does not list (a missing file, a ../ ref out of the skill, another skill's URI) with SkillVerificationError reason unlisted, before sending any request."
    },
    'skills:verify:directory-ahead-of-entry': {
        source: `${SKILLS_SPEC}L609-L617`,
        behavior:
            'A file added after the host fetched the entry appears in resources/directory/read, but SkillsClient.read under the held entry refuses it as unlisted; after skills/get returns the new entry, the file reads and verifies.'
    },
    'skills:verify:dynamic': {
        source: `${SKILLS_SPEC}L231`,
        behavior:
            'A skill whose resources is "dynamic" reads with verified: false (no listing, size or digest to check), but its SKILL.md frontmatter is still compared with the entry, and a ref that climbs out of the skill root is refused as unlisted before any request.'
    },
    'skills:host:lazy': {
        source: `${SKILLS_SPEC}L503`,
        behavior: "SkillsClient.list() and get() fetch none of a skill's files: no resources/read is sent."
    },
    'skills:directory:children': {
        source: `${SKILLS_SPEC}L601-L603`,
        behavior:
            'resources/directory/read returns the direct children of a directory, not recursively: files with their Resource metadata, subdirectories as inode/directory resources.'
    },
    'skills:directory:pagination': {
        source: `${SKILLS_SPEC}L604`,
        behavior: 'resources/directory/read pages by cursor, and SkillsClient.readDirectory walks every page.'
    },
    'skills:directory:not-a-directory': {
        source: `${SKILLS_SPEC}L601`,
        behavior: 'resources/directory/read of a file URI, or of a URI that does not exist, fails with -32602 (Invalid params).'
    },
    'skills:directory:client-gated': {
        source: `${SKILLS_SPEC}L64`,
        behavior:
            'Against a server that does not declare directoryRead, SkillsClient.readDirectory throws CAPABILITY_NOT_SUPPORTED without sending resources/directory/read.'
    },
    'skills:directory:undeclared': {
        source: `${SKILLS_SPEC}L881`,
        behavior:
            'A server that does not declare directoryRead answers resources/directory/read as an unknown method: -32601 (Method not found).',
        entryExclusions: [
            { arm: 'entryModern', reason: 'modern-error-surface', note: 'an unknown method answers HTTP 404, surfaced as SdkHttpError' }
        ]
    },
    'typescript:skills:cache-fields:absent': {
        source: 'sdk',
        behavior:
            'On 2025-11-25, skills/list, skills/get and resources/directory/read results carry no ttlMs or cacheScope, and SkillsClient returns none.',
        removedInSpecVersion: '2026-07-28',
        supersededBy: 'skills:cache-fields:present',
        note: "2025-11-25 has no CacheableResult; serving skills there is this SDK's backport"
    },
    'skills:cache-fields:present': {
        source: `${SKILLS_SPEC}L353`,
        behavior:
            'On 2026-07-28, skills/list, skills/get and resources/directory/read results carry ttlMs and cacheScope (0 and private by default, the cacheHint values when set), and SkillsClient list(), get() and readDirectory() return them.',
        addedInSpecVersion: '2026-07-28',
        supersedes: ['typescript:skills:cache-fields:absent'],
        transports: ['entryModern'],
        note: "only entryModern negotiates 2026-07-28; the other arms' 2026 cells run a legacy client"
    },
    'skills:cache-fields:client-rejects-missing': {
        source: `${SKILLS_SPEC}L353`,
        behavior:
            'On 2026-07-28, a skills/list, skills/get or resources/directory/read result missing ttlMs, cacheScope or both makes SkillsClient throw INVALID_RESULT, with skipInvalid too.',
        addedInSpecVersion: '2026-07-28',
        transports: ['entryModern'],
        note: "only entryModern negotiates 2026-07-28; the other arms' 2026 cells run a legacy client"
    },
    'skills:result-type': {
        source: `${SKILLS_SPEC}L349`,
        behavior: 'On 2026-07-28, skills/list, skills/get and resources/directory/read results carry resultType "complete" on the wire.',
        addedInSpecVersion: '2026-07-28',
        transports: ['entryModern'],
        note: "only entryModern negotiates 2026-07-28; the other arms' 2026 cells run a legacy client"
    },
    'skills:host:cache-refetch': {
        source: `${SKILLS_SPEC}L504`,
        behavior:
            "A skill file served from the client's response cache that no longer matches a fresh entry is fetched again and verifies; a copy that matches is served from the cache.",
        addedInSpecVersion: '2026-07-28',
        transports: ['entryModern'],
        note: "only entryModern negotiates 2026-07-28; the other arms' 2026 cells run a legacy client"
    },
    'skills:uri:other-scheme': {
        source: `${SKILLS_SPEC}L106`,
        behavior:
            'A source served under another scheme (baseUri github://owner/repo/skills) publishes its resource template, skills/list and skills/get entries under that scheme, and its files read and verify there.'
    },
    'typescript:skills:source:list-resources': {
        source: 'sdk',
        behavior:
            "resources/list shows what a SkillSource's listResources returns, minus URIs outside the extension's baseUri (dropped with a warning); a source without listResources lists nothing."
    },
    'typescript:skills:source:invalid-entries': {
        source: 'sdk',
        behavior:
            'Invalid entries from a SkillSource are dropped from skills/list with a warning; with strict: true the request fails with -32603 (Internal error) instead.'
    },
    'typescript:skills:client:skip-invalid': {
        source: 'sdk',
        behavior:
            'A skills/list that repeats a URI makes SkillsClient.list() throw INVALID_RESULT naming every copy; with skipInvalid it returns the valid entries and lists the refused ones, by index, in invalid.'
    },
    'typescript:skills:attach:rules': {
        source: 'sdk',
        behavior:
            'The deprecated SkillsExtension.attach: attaching the same skills extension to a server twice does nothing; attaching a second extension throws and leaves the server serving the first; attaching to a connected server throws.',
        transports: ['inMemory'],
        note: 'local API; the transport plays no part'
    },
    'typescript:skills:extension:one-per-server': {
        source: 'sdk',
        behavior:
            'A server takes one skills extension: passing two, or the same one twice, in extensions fails construction; a server with one serves its catalog.',
        transports: ['inMemory'],
        note: 'local API; the transport plays no part'
    },
    'typescript:skills:extension:wrapped': {
        source: 'sdk',
        behavior:
            "An extension that reuses the skills extension's id and calls its setup is advertised as the skills extension alone; its middleware wraps the skills methods, and a resource template it registers first matches ahead of the skills template."
    },
    'typescript:skills:catalog:reload-notifies': {
        source: 'sdk',
        behavior:
            "SkillCatalog.reload() that adds or removes a skill, or changes a skill's description, reports listChanged: true and sends notifications/resources/list_changed through every connected server it is set up on; a reload that changes only file content reports listChanged: false and sends nothing.",
        transports: STATEFUL_TRANSPORTS,
        removedInSpecVersion: '2026-07-28',
        supersededBy: 'typescript:skills:catalog:reload-listen',
        note: 'per-request hosting keeps no live server, and on 2026-07-28 list changes reach clients only through subscriptions/listen'
    },
    'typescript:skills:catalog:reload-listen': {
        source: 'sdk',
        behavior:
            'Behind createMcpHandler on 2026-07-28, SkillCatalog.reload() alone reaches no client (each per-request server has closed); when it reports listChanged, handler.notify.resourcesChanged() delivers notifications/resources/list_changed to a subscriptions/listen stream that asked for resource list changes.',
        addedInSpecVersion: '2026-07-28',
        transports: ['entryModern'],
        supersedes: ['typescript:skills:catalog:reload-notifies'],
        note: 'Hosted by the test body via createMcpHandler so it can publish via handler.notify, as resources:listen:list-changed is.'
    },

    // Events extension (SEP-3415): served only on 2026-07-28.

    'events:capability:declared': {
        ...EVENTS_CELLS,
        source: `${EVENTS_SPEC}#capability-negotiation`,
        behavior:
            "A server that offers Events declares extensions['io.modelcontextprotocol/events'] with a settings object; an absent or false listChanged means no list-change notifications."
    },
    'typescript:events:capability:empty': {
        ...EVENTS_CELLS,
        source: 'sdk',
        behavior: "This SDK's server declares the Events capability as {}."
    },
    'events:fallback:method-not-found': {
        ...EVENTS_CELLS,
        source: `${EVENTS_SPEC}#capability-negotiation`,
        behavior: 'A server without the extension answers events/* with -32601.'
    },
    'events:list:descriptors': {
        ...EVENTS_CELLS,
        source: `${EVENTS_SPEC}#listing-available-events`,
        behavior: 'events/list returns name, description, delivery, inputSchema, payloadSchema and _meta per event type.'
    },
    'events:list:delivery': {
        ...EVENTS_CELLS,
        source: `${EVENTS_SPEC}#delivery-modes`,
        behavior: 'delivery is a non-empty subset of poll, push, webhook.'
    },
    'typescript:events:delivery:inferred': {
        ...EVENTS_CELLS,
        source: 'sdk',
        behavior:
            'delivery is computed from the configuration: poll and push unless the definition turns them off, webhook only when webhook delivery is configured and the definition does not turn it off; a definition that turns off every mode the server offers throws TypeError.'
    },
    'events:poll:bootstrap': {
        ...EVENTS_CELLS,
        source: `${EVENTS_SPEC}#poll-based-delivery`,
        behavior: 'A poll with cursor: null returns no events and a fresh cursor.'
    },
    'events:poll:replay': {
        ...EVENTS_CELLS,
        source: `${EVENTS_SPEC}#poll-based-delivery`,
        behavior: 'A poll with a cursor returns the events after it with hasMore and nextPollMs.'
    },
    'events:poll:has-more': {
        ...EVENTS_CELLS,
        source: `${EVENTS_SPEC}#poll-based-delivery`,
        behavior: 'maxEvents caps a batch, sets hasMore and an intermediate cursor.'
    },
    'events:poll:truncated': {
        ...EVENTS_CELLS,
        source: `${EVENTS_SPEC}#cursor-lifecycle`,
        behavior: 'A cursor past retention yields truncated: true and a fresh cursor, never an error.'
    },
    'events:poll:errors': {
        ...EVENTS_CELLS,
        source: `${EVENTS_SPEC}#error-handling`,
        behavior: 'Unknown name -32023, bad arguments -32602, mode not offered -32026.'
    },
    'events:cursor:absent-is-null': {
        ...EVENTS_CELLS,
        source: `${EVENTS_SPEC}#cursor-lifecycle`,
        behavior: 'An absent cursor is treated like null in requests and results.'
    },
    'events:cursor:max-age': {
        ...EVENTS_CELLS,
        source: `${EVENTS_SPEC}#cursor-lifecycle`,
        behavior:
            'With maxAgeMs, replay starts at the later of the cursor and now − maxAgeMs, with truncated: true when that floor passes the cursor; with cursor: null it is ignored.'
    },
    'typescript:events:emit-only:no-replay': {
        ...EVENTS_CELLS,
        source: `${EVENTS_SPEC}#cursor-lifecycle`,
        behavior:
            'An emit-only type registered with replay: false answers cursor: null and truncated: false to poll, push and webhook subscribers, and replays nothing for a cursor.'
    },
    'events:push:active-first': {
        ...EVENTS_CELLS,
        source: `${EVENTS_SPEC}#event-delivery`,
        behavior: 'notifications/events/active is the first message on a stream, with the request id in _meta.'
    },
    'events:push:heartbeat-grant': {
        ...EVENTS_CELLS,
        source: `${EVENTS_SPEC}#lifecycle`,
        behavior: 'The server grants heartbeatMs on every active and heartbeats within it.'
    },
    'events:push:delivery': {
        ...EVENTS_CELLS,
        source: `${EVENTS_SPEC}#event-delivery`,
        behavior: 'Events arrive as notifications/events/event with a cursor.'
    },
    'events:push:terminated': {
        ...EVENTS_CELLS,
        source: `${EVENTS_SPEC}#subscription-termination`,
        behavior: 'A server-ended stream sends notifications/events/terminated with the nested error.'
    },
    'events:push:cancel': {
        ...EVENTS_CELLS,
        source: `${EVENTS_SPEC}#lifecycle`,
        behavior: 'Aborting the stream stops delivery and releases the subscription.'
    },
    'events:webhook:auth-required': {
        ...EVENTS_CELLS,
        source: `${EVENTS_SPEC}#subscription-identity`,
        behavior: 'events/subscribe without a principal answers -32024.'
    },
    'events:webhook:https-required': {
        ...EVENTS_CELLS,
        source: `${EVENTS_SPEC}#webhook-security`,
        behavior: 'A non-https callback answers -32602.'
    },
    'events:webhook:secret-format': {
        ...EVENTS_CELLS,
        source: `${EVENTS_SPEC}#subscribing-eventssubscribe`,
        behavior: 'A secret that is not whsec_ + 24–64 bytes answers -32602.'
    },
    'events:webhook:identity': {
        ...EVENTS_CELLS,
        source: `${EVENTS_SPEC}#subscription-identity`,
        behavior: 'The id is stable for (principal, url, name, arguments) across refreshes.'
    },
    'events:webhook:ttl': {
        ...EVENTS_CELLS,
        source: `${EVENTS_SPEC}#subscription-ttl`,
        behavior:
            "refreshBefore is at most the suggestion, except when clamped up to the server's floor, and at most the server cap; a server that does not grant no-expiry answers ttlMs: null with a finite refreshBefore."
    },
    'typescript:events:webhook:no-expiry-refused': {
        ...EVENTS_CELLS,
        source: 'sdk',
        behavior: "This SDK's server never grants no-expiry: a ttlMs: null subscribe gets a finite refreshBefore within the cap."
    },
    'events:webhook:refresh': {
        ...EVENTS_CELLS,
        source: `${EVENTS_SPEC}#subscription-identity`,
        behavior: 'A refresh resets the TTL and rotates the secret with dual signing.'
    },
    'events:webhook:unsubscribe': {
        ...EVENTS_CELLS,
        source: `${EVENTS_SPEC}#unsubscribing-eventsunsubscribe`,
        behavior: 'Unsubscribe removes the subscription; an unknown key answers -32023.'
    },
    'events:webhook:verification': {
        ...EVENTS_CELLS,
        source: `${EVENTS_SPEC}#webhook-security`,
        behavior: 'Delivery starts only after the endpoint echoes the challenge.'
    },
    'events:webhook:signature': {
        ...EVENTS_CELLS,
        source: `${EVENTS_SPEC}#webhook-security`,
        behavior: 'Deliveries carry Standard Webhooks headers and X-MCP-Subscription-Id, signed over the raw body.'
    },
    'events:webhook:webhook-id': {
        ...EVENTS_CELLS,
        source: `${EVENTS_SPEC}#webhook-security`,
        behavior: 'webhook-id is per message, reused on retries, and not the eventId.'
    },
    'events:webhook:final-statuses': {
        ...EVENTS_CELLS,
        source: `${EVENTS_SPEC}#webhook-event-delivery`,
        behavior: '410 and 413 are not retried.'
    },
    'typescript:events:webhook:retry-schedule': {
        ...EVENTS_CELLS,
        source: `${EVENTS_SPEC}#webhook-event-delivery`,
        behavior:
            'A webhook POST that fails is attempted again after each wait in webhookRetryDelaysMs, under the same webhook-id, then abandoned.'
    },
    'typescript:events:webhook:settled': {
        ...EVENTS_CELLS,
        source: `${EVENTS_SPEC}#webhook-event-delivery`,
        behavior: 'After await emit() and await events.settled(), every webhook POST the emit started has been answered.'
    },
    'typescript:events:webhook:redelivery': {
        ...EVENTS_CELLS,
        source: `${EVENTS_SPEC}#webhook-event-delivery`,
        behavior:
            'A webhook POST handed to webhookRetryQueue and passed to redeliver() reaches the receiver again under the same webhook-id.'
    },
    'events:webhook:terminated': {
        ...EVENTS_CELLS,
        source: `${EVENTS_SPEC}#subscription-termination`,
        behavior: 'A server-ended webhook subscription receives a signed terminated body.'
    },
    'events:mcp-name': {
        ...EVENTS_CELLS,
        source: `${EVENTS_SPEC}#streamable-http-routing-headers`,
        behavior: 'events/* requests that name an event carry Mcp-Name set to the event name; events/list carries none.'
    },
    'events:mcp-param': {
        ...EVENTS_CELLS,
        source: `${EVENTS_SPEC}#custom-headers-from-subscription-arguments`,
        behavior: 'Annotated arguments are mirrored into Mcp-Param-*; a mismatch answers 400 / -32020.'
    },
    'events:client:gating': {
        ...EVENTS_CELLS,
        source: `${EVENTS_SPEC}#capability-negotiation`,
        behavior: 'The client refuses events/* when the server did not declare the extension.'
    },
    'events:client:mode-selection': {
        ...EVENTS_CELLS,
        source: `${EVENTS_SPEC}#delivery-mode-selection`,
        behavior: 'The client prefers webhook, then push, then poll among the modes it can use.'
    },
    'events:client:dedupe': {
        ...EVENTS_CELLS,
        source: `${EVENTS_SPEC}#event-occurrences`,
        behavior: 'The client delivers each eventId once per subscription.'
    },
    'typescript:events:extensions:rules': {
        ...EVENTS_CELLS,
        source: 'sdk',
        behavior:
            "Two Events extensions in one server's extensions fail its construction; one EventsExtension serves every server constructed with it; an EventsClientExtension serves one client, and a second client constructed with it fails."
    },
    'typescript:events:definition:kinds': {
        ...EVENTS_CELLS,
        source: 'sdk',
        behavior: 'registerEvent takes check or emitOnly: true, never both.'
    },
    'typescript:events:errors': {
        ...EVENTS_CELLS,
        source: 'sdk',
        behavior: 'Events errors surface as EventsError with kind; no compatible mode is NoCompatibleDeliveryModeError.'
    },
    'typescript:events:store:replicas': {
        ...EVENTS_CELLS,
        source: 'sdk',
        behavior: 'Two servers sharing a WebhookSubscriptionStore serve one subscription.'
    },
    'typescript:events:store:restart': {
        ...EVENTS_CELLS,
        source: 'sdk',
        behavior:
            "A server rebuilt over the same WebhookSubscriptionStore keeps delivering an emit-only type to a stored subscription, without a resubscribe or a new verification; a check type resumes at the subscription's next refresh, from the cursor the client supplies."
    },
    'typescript:events:trusted-origins': {
        ...EVENTS_CELLS,
        source: 'sdk',
        behavior: 'trustedOrigins admits http: only for exact listed origins.'
    },
    'typescript:events:experimental:subpaths': {
        ...EVENTS_CELLS,
        source: 'sdk',
        behavior:
            'The experimental Events API is exported only from the ext/events subpaths (and server/ext/events/node); the @modelcontextprotocol/server and @modelcontextprotocol/client roots export none of it.'
    },
    'typescript:events:webhook:verify-request': {
        ...EVENTS_CELLS,
        source: `${EVENTS_SPEC}#webhook-security`,
        behavior:
            "verifyWebhookRequest() answers a server's verification challenge with a pending secret and verifies the signed event that follows."
    }
} satisfies Record<string, Requirement>;

export type RequirementId = keyof typeof REQUIREMENTS;
