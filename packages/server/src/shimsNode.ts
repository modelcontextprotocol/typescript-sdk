/**
 * Node.js runtime shims for server package
 *
 * This file is selected via package.json export conditions when running in Node.js.
 */
import type { ProtocolInstrumentation } from '@modelcontextprotocol/core-internal';

export { AjvJsonSchemaValidator as DefaultJsonSchemaValidator } from '@modelcontextprotocol/core-internal/validators/ajv';
export { default as process } from 'node:process';

declare const __MCP_SERVER_DIST__: boolean;

export async function loadDefaultInstrumentation(): Promise<ProtocolInstrumentation> {
    if (typeof __MCP_SERVER_DIST__ === 'boolean' && __MCP_SERVER_DIST__) {
        const entry = '@modelcontextprotocol/server/' + 'opentelemetry';
        return loadRuntimeInstrumentation(entry);
    }

    // Test and example workspaces resolve the TypeScript sources without a dist build.
    const module = await import('./server/openTelemetry');
    return module.defaultInstrumentation();
}

async function loadRuntimeInstrumentation(entry: string): Promise<ProtocolInstrumentation> {
    // Keep a runtime import so downstream single-file bundlers omit the optional module.
    const module = (await import(entry)) as typeof import('./server/openTelemetry');
    return module.defaultInstrumentation();
}
