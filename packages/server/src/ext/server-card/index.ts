/**
 * `@modelcontextprotocol/server/ext/server-card`: hosts a Server Card (SEP-2127).
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 * @module
 */

import type * as z from 'zod/v4';

import type { McpServer } from '../../server/mcp';
import type { Server } from '../../server/server';
import { serverIdentityOf } from '../../server/server';
import { CardFieldsSchema } from './schema';

const CARD_SCHEMA = 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json';
const CARD_TYPE = 'application/mcp-server-card+json';

/** The endpoint's `url`, plus any Server Card fields to add or override. @experimental */
export interface ServerCardOptions extends Partial<z.infer<typeof CardFieldsSchema>> {
    /** The public URL of the MCP endpoint, not a template. It is the card's only remote unless you pass `remotes`. */
    url: string | URL;
}

/**
 * Creates a handler that serves the server's info as a Server Card at `<url>/server-card`, and lists it in
 * `/.well-known/ai-catalog.json`. The handler returns `undefined` for other paths. Throws if the card is invalid.
 *
 * @experimental
 */
export function createServerCardHandler(
    server: McpServer | Server,
    options: ServerCardOptions
): (request: Request) => Promise<Response> | undefined {
    const url = new URL(options.url);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) {
        throw new TypeError('A Server Card needs an HTTP(S) url with no username or password');
    }
    const fields = CardFieldsSchema.parse({
        ...serverIdentityOf('server' in server ? server.server : server),
        remotes: [{ type: 'streamable-http', url: url.href }],
        ...Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined))
    });

    const path = url.pathname.replace(/\/?$/, '/server-card');
    const [namespace, name] = fields.name.split('/');
    const identifier = `urn:air:${namespace!.split('.').toReversed().join('.')}:mcp:${name}`;
    const card = JSON.stringify({ $schema: CARD_SCHEMA, ...fields });
    const catalog = JSON.stringify({ specVersion: '1.0', entries: [{ identifier, type: CARD_TYPE, url: url.origin + path }] });

    return request => {
        const { pathname } = new URL(request.url);
        if (pathname === path) return serve(request, card, CARD_TYPE);
        return pathname === '/.well-known/ai-catalog.json' ? serve(request, catalog, 'application/ai-catalog+json') : undefined;
    };
}

async function serve(request: Request, body: string, type: string): Promise<Response> {
    const cors = {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET',
        'Access-Control-Allow-Headers': 'Content-Type, If-None-Match',
        'Access-Control-Expose-Headers': 'ETag'
    };
    if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response(null, { status: request.method === 'OPTIONS' ? 204 : 405, headers: { ...cors, Allow: 'GET, HEAD, OPTIONS' } });
    }
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body));
    const etag = `"${btoa(String.fromCodePoint(...new Uint8Array(hash)))}"`;
    const headers = { ...cors, 'Cache-Control': 'public, max-age=3600', ETag: etag };
    const known = request.headers.get('if-none-match');
    if (known === '*' || known?.includes(etag)) return new Response(null, { status: 304, headers });
    return new Response(request.method === 'HEAD' ? null : body, { headers: { ...headers, 'Content-Type': type } });
}
