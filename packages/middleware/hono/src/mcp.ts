import type { CreateMcpHandlerOptions, McpHttpHandler, McpServerFactory } from '@modelcontextprotocol/server';
import { createMcpHandler, localhostAllowedHostnames, localhostAllowedOrigins } from '@modelcontextprotocol/server';
import type { MiddlewareHandler } from 'hono';
import { cloneRawRequest } from 'hono/request';

import { hostHeaderValidation } from './middleware/hostHeaderValidation';
import { originValidation } from './middleware/originValidation';

/**
 * Options for {@linkcode mcp}: those of `createMcpHandler`, plus the `Host` and `Origin` allowlists.
 */
export interface McpMiddlewareOptions extends CreateMcpHandlerOptions {
    /** Hostnames accepted in the `Host` header, without a port. Defaults to localhost only. */
    allowedHosts?: string[];
    /** Hostnames accepted in the `Origin` header, without a port. Defaults to localhost only. Requests with no `Origin` pass. */
    allowedOrigins?: string[];
}

/**
 * Serves MCP on a route of an existing Hono app: `app.all('/mcp', mcp(factory))`.
 *
 * Validates `Host` and `Origin` against DNS rebinding (localhost only by default), then
 * hands the request to `createMcpHandler` with the `authInfo` and `parsedBody` that earlier middleware
 * set on the context. It verifies no tokens itself.
 *
 * @param factory - Builds a fresh server for each request
 * @param options - Configuration options
 * @returns A Hono middleware that also carries the handler's `notify`, `bus` and `close`
 */
export function mcp(factory: McpServerFactory, options: McpMiddlewareOptions = {}): MiddlewareHandler & Omit<McpHttpHandler, 'fetch'> {
    const { allowedHosts = localhostAllowedHostnames(), allowedOrigins = localhostAllowedOrigins(), ...handlerOptions } = options;
    const guards = [hostHeaderValidation(allowedHosts), originValidation(allowedOrigins)];
    const { fetch, ...controls } = createMcpHandler(factory, handlerOptions);

    const middleware: MiddlewareHandler = async c => {
        for (const guard of guards) {
            const rejection = await guard(c, async () => {});
            if (rejection) return rejection;
        }

        const parsedBody = c.get('parsedBody');
        // A body that earlier middleware read survives only in Hono's cache.
        const request = parsedBody === undefined && c.req.raw.bodyUsed ? await cloneRawRequest(c.req) : c.req.raw;
        const response = await fetch(request, { authInfo: c.get('authInfo'), parsedBody });
        // Returning the response as is would drop headers set with c.header().
        return c.newResponse(response.body, response);
    };

    return Object.assign(middleware, controls);
}
