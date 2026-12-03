/**
 * Error codes for protocol errors that cross the wire as JSON-RPC error responses.
 * These follow the JSON-RPC specification and MCP-specific extensions.
 */
export enum ProtocolErrorCode {
    // Standard JSON-RPC error codes
    ParseError = -32_700,
    InvalidRequest = -32_600,
    MethodNotFound = -32_601,
    InvalidParams = -32_602,
    InternalError = -32_603,

    // MCP-specific error codes
    /**
     * Resource not found.
     *
     * The 2025-11-25 resource-not-found code. The SDK's own `resources/read`
     * misses answer `-32602` (Invalid Params) on every protocol revision. A
     * handler-thrown `-32002` keeps its code on 2025-11-25 sessions and is
     * mapped to `-32602` on 2026-07-28 sessions, per that revision's MUST.
     * Clients recognise `-32002` from peers (the spec's "clients SHOULD also
     * accept `-32002`" clause). Prefer throwing `ResourceNotFoundError`.
     */
    ResourceNotFound = -32_002,
    /**
     * Processing the request requires a capability the client did not declare
     * in the request's `clientCapabilities` (protocol revision 2026-07-28).
     */
    MissingRequiredClientCapability = -32_021,
    /**
     * The request's protocol version is unknown to the server or unsupported
     * by it (protocol revision 2026-07-28).
     */
    UnsupportedProtocolVersion = -32_022,
    UrlElicitationRequired = -32_042
}
