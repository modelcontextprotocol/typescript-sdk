import type { CallToolResult, ServerContext } from '@modelcontextprotocol/core-internal';

/** Context passed to {@linkcode ToolErrorHandler}. */
export type ToolErrorContext = {
    /** The error thrown by the tool handler. */
    error: unknown;
    /** The name of the tool whose handler threw. */
    toolName: string;
    /** The raw `arguments` payload from the request; it may be undefined or fail input validation. */
    args: unknown;
    /** The request context. */
    ctx: ServerContext;
};

/**
 * Shapes the result sent when a `tools/call` handler throws.
 *
 * Return the {@linkcode CallToolResult} to send. The default converts an
 * `Error` to its message with `isError: true`.
 */
export type ToolErrorHandler = (context: ToolErrorContext) => CallToolResult | Promise<CallToolResult>;

/** Runs `handler` when configured, otherwise the default message-only result. */
export function resolveToolErrorResult(
    handler: ToolErrorHandler | undefined,
    context: ToolErrorContext,
    fallback: () => CallToolResult
): CallToolResult | Promise<CallToolResult> {
    return handler ? handler(context) : fallback();
}
