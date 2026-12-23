/**
 * `@modelcontextprotocol/server/ext/server-card`: hosts Server Cards (SEP-2127) and the AI Catalog that lists them.
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 * @module
 */

import type { Implementation } from '@modelcontextprotocol/core-internal';
import type * as z from 'zod/v4';

import type { McpServer } from '../../server/mcp';
import type { Server } from '../../server/server';
import { serverIdentityOf } from '../../server/server';
import { CARD_TYPE, CardFieldsSchema, CatalogEntrySchema } from './schema';

const CARD_SCHEMA = 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json';

/** Options for {@linkcode serverCardResponse}, including any Server Card fields to add or override. @experimental */
export interface ServerCardOptions extends Partial<z.infer<typeof CardFieldsSchema>> {
    /** The request being answered, for `304`, `HEAD` and `OPTIONS`. Without it, the response is always the full document. */
    request?: Request;
    /** The public URL of the MCP endpoint. It is the card's only remote unless you pass `remotes`. */
    url?: string | URL;
}

/** Options for {@linkcode aiCatalogResponse}. @experimental */
export interface AICatalogOptions {
    /** The request being answered, for `304`, `HEAD` and `OPTIONS`. Without it, the response is always the full document. */
    request?: Request;
    /** Who operates the catalog. */
    host?: { displayName: string; identifier?: string; documentationUrl?: string; logoUrl?: string };
    /** Catalog-level extension data. */
    extensions?: Record<string, unknown>;
}

/** An `identifier` with either the card's `url` or its inline `data`. `type` defaults to a Server Card. @experimental */
export type AICatalogEntry = z.input<typeof CatalogEntrySchema>;

/**
 * Responds with the Server Card for a server or its info, usually at `<MCP URL>/server-card`. Rejects if the card is invalid.
 *
 * @experimental
 */
export async function serverCardResponse(server: McpServer | Server | Implementation, options: ServerCardOptions = {}): Promise<Response> {
    // A Request fits the options type, and its own url would be published as the endpoint.
    if ('method' in options) throw new TypeError('Pass the request as an option: { request, url }');
    const { request, url, ...overrides } = options;
    const fields = CardFieldsSchema.parse({
        ...('connect' in server ? serverIdentityOf('server' in server ? server.server : server) : server),
        ...(url !== undefined && { remotes: [{ type: 'streamable-http', url: String(url) }] }),
        ...Object.fromEntries(Object.entries(overrides).filter(([, value]) => value !== undefined))
    });
    return serve(request, JSON.stringify({ $schema: CARD_SCHEMA, ...fields }), CARD_TYPE);
}

/**
 * Responds with an AI Catalog of `entries`, usually at `/.well-known/ai-catalog.json`.
 * Rejects unless each entry has an `identifier` and either an absolute `url` or `data`.
 *
 * @experimental
 */
export async function aiCatalogResponse(entries: readonly AICatalogEntry[], options: AICatalogOptions = {}): Promise<Response> {
    const { request, host, extensions } = options;
    const catalog = { specVersion: '1.0', host, entries: CatalogEntrySchema.array().parse(entries), extensions };
    return serve(request, JSON.stringify(catalog), 'application/ai-catalog+json');
}

async function serve(request: Request | undefined, body: string, type: string): Promise<Response> {
    const cors = {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET',
        'Access-Control-Allow-Headers': 'Content-Type, If-None-Match',
        'Access-Control-Expose-Headers': 'ETag'
    };
    if (request && request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response(null, { status: request.method === 'OPTIONS' ? 204 : 405, headers: { ...cors, Allow: 'GET, HEAD, OPTIONS' } });
    }
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body));
    const etag = `"${btoa(String.fromCodePoint(...new Uint8Array(hash)))}"`;
    const headers = { ...cors, 'Cache-Control': 'public, max-age=3600', ETag: etag };
    const known = request?.headers.get('if-none-match');
    if (known === '*' || known?.includes(etag)) return new Response(null, { status: 304, headers });
    return new Response(request?.method === 'HEAD' ? null : body, { headers: { ...headers, 'Content-Type': type } });
}
