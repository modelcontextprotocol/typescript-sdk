import type { ProtocolInstrumentation } from '@modelcontextprotocol/core-internal';
import { openTelemetryInstrumentation } from '@modelcontextprotocol/core-internal';

let shared: ProtocolInstrumentation | undefined;
let warned = false;

/** OpenTelemetry instrumentation a `Server` attaches when `openTelemetry` is `true`; created on first use and shared. */
export function defaultInstrumentation(): ProtocolInstrumentation {
    return (shared ??= openTelemetryInstrumentation('@modelcontextprotocol/server'));
}

// Warns once, because a stateless handler builds a server for every request.
export function warnOpenTelemetryRemoved(): void {
    if (warned) return;
    warned = true;
    console.warn('[mcp-sdk] `openTelemetry: true` is ignored because this server was bundled with MCP_NO_OTEL.');
}
