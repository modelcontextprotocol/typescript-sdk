import type { ProtocolInstrumentation } from '@modelcontextprotocol/core-internal';
import { openTelemetryInstrumentation } from '@modelcontextprotocol/core-internal/shared/openTelemetry';

let shared: ProtocolInstrumentation | undefined;

/** OpenTelemetry instrumentation a `Client` attaches when `openTelemetry` is `true`; created on first use and shared. */
export function defaultInstrumentation(): ProtocolInstrumentation {
    return (shared ??= openTelemetryInstrumentation('@modelcontextprotocol/client'));
}
