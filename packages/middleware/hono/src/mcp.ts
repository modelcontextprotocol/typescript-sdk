import type { CreateMcpHandlerOptions, McpHttpHandler, McpServerFactory } from '@modelcontextprotocol/server';
import {
    createMcpHandler,
    localhostAllowedHostnames,
    localhostAllowedOrigins,
    validateHostHeader,
    validateOriginHeader
} from '@modelcontextprotocol/server';
import type { MiddlewareHandler } from 'hono';
import { cloneRawRequest } from 'hono/request';

/**
 * Options for {@linkcode mcp}: those of `createMcpHandler`, plus the `Host` and `Origin` allowlists.
 */
export interface McpMiddlewareOptions extends CreateMcpHandlerOptions {
    /** Hostnames accepted in the `Host` header (or the request URL when there is none), without a port. Defaults to localhost only. */
    allowedHosts?: string[];
    /** Hostnames accepted in the `Origin` header, without a port. Defaults to localhost only. Requests with no `Origin` pass. */
    allowedOrigins?: string[];
}

/**
 * Serves MCP on a route of an existing Hono app: `app.all('/mcp', mcp(factory))`.
 *
 * Validates `Host` and `Origin` against DNS rebinding (localhost only by default), then
 * hands the request to `createMcpHandler` with the `authInfo` that earlier middleware set on the context.
 * It verifies no tokens itself. Middleware that consumes `c.req.raw` directly must set `parsedBody`.
 *
 * @param factory - Builds a fresh server for each request
 * @param options - Configuration options
 * @returns A Hono middleware that also carries the handler's `notify`, `bus` and `close`
 */
export function mcp(factory: McpServerFactory, options: McpMiddlewareOptions = {}): MiddlewareHandler & Omit<McpHttpHandler, 'fetch'> {
    const { allowedHosts = localhostAllowedHostnames(), allowedOrigins = localhostAllowedOrigins(), ...handlerOptions } = options;
    const { fetch, ...controls } = createMcpHandler(factory, handlerOptions);

    const middleware: MiddlewareHandler = async c => {
        // HTTP/2 and app.request() carry the host only in the URL.
        const host = c.req.header('host') ?? (URL.canParse(c.req.url) ? new URL(c.req.url).host : undefined);
        for (const check of [validateHostHeader(host, allowedHosts), validateOriginHeader(c.req.header('origin'), allowedOrigins)]) {
            if (!check.ok) return c.json({ jsonrpc: '2.0', error: { code: -32_000, message: check.message }, id: null }, 403);
        }

        // A body that earlier middleware read comes from Hono's cache, or failing that from parsedBody.
        const request = c.req.raw.bodyUsed ? await cloneRawRequest(c.req).catch(() => c.req.raw) : c.req.raw;
        const parsedBody = request.bodyUsed ? c.get('parsedBody') : undefined;
        const response = await fetch(request, { authInfo: c.get('authInfo'), parsedBody });
        // Returning the response as is would drop headers set with c.header().
        return c.newResponse(response.body, response);
    };

    return Object.assign(middleware, controls);
}
