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
import { CARD_TYPE, CardFieldsSchema, CatalogEntrySchema, HostLinksSchema } from './schema';

const CARD_SCHEMA = 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json';

/** Options for {@linkcode createServerCardHandler}, including any Server Card fields to add or override. @experimental */
export interface ServerCardOptions extends Partial<z.infer<typeof CardFieldsSchema>> {
    /** The MCP endpoint: a full URL, or a path on the request's host. Defaults to `/mcp`. It is the card's only remote unless you pass `remotes`. */
    url?: string | URL;
}

/** Options for {@linkcode createAiCatalogHandler}. @experimental */
export interface AiCatalogOptions {
    /** Who operates the catalog. Its links must be absolute URLs with no username or password. */
    host?: { displayName: string; identifier?: string; documentationUrl?: string; logoUrl?: string };
    /** Catalog-level extension data. */
    extensions?: Record<string, unknown>;
}

/** An `identifier` with either the card's `url` (or path) or its inline `data`. `type` defaults to a Server Card. @experimental */
export type AiCatalogEntry = z.input<typeof CatalogEntrySchema>;

/** Serves one document, without reading the request's path. @experimental */
export interface DiscoveryHttpHandler {
    /** Answers `GET`, `HEAD` and `OPTIONS`, and any other method with `405`. */
    fetch: (request: Request) => Promise<Response>;
}

/** Serves a Server Card, and can be listed with {@linkcode createAiCatalogHandler}. @experimental */
export interface ServerCardHandler extends DiscoveryHttpHandler {
    /** How a catalog lists this card. Spread it to override a field. */
    entry: { identifier: string; url: string };
}

/**
 * Creates a handler for the Server Card of a server or its info. Mount it at `<MCP URL>/server-card`. Throws if the card is invalid.
 *
 * @experimental
 */
export function createServerCardHandler(server: McpServer | Server | Implementation, options: ServerCardOptions = {}): ServerCardHandler {
    const { url = '/mcp', ...overrides } = options;
    const card = CardFieldsSchema.parse({
        ...('connect' in server ? serverIdentityOf('server' in server ? server.server : server) : server),
        remotes: [{ type: 'streamable-http', url: String(url) }],
        ...Object.fromEntries(Object.entries(overrides).filter(([, value]) => value !== undefined))
    });
    const endpoint = options.url ?? card.remotes!.find(remote => !remote.url.includes('{'))?.url ?? url;
    const [namespace, name] = card.name.split('/');
    return {
        entry: {
            identifier: `urn:air:${namespace!.split('.').toReversed().join('.')}:mcp:${name}`,
            url: String(endpoint).split(/[?#]/)[0]!.replace(/\/?$/, '/server-card')
        },
        fetch: async request => serve(request, { $schema: CARD_SCHEMA, ...card, remotes: withOrigin(card.remotes!, request) }, CARD_TYPE)
    };
}

/**
 * Creates a handler for an AI Catalog of card handlers and plain entries. Mount it at `/.well-known/ai-catalog.json`.
 * Throws if an entry is invalid, or two card handlers share a name or URL.
 *
 * @experimental
 */
export function createAiCatalogHandler(
    items: readonly (ServerCardHandler | AiCatalogEntry)[],
    options: AiCatalogOptions = {}
): DiscoveryHttpHandler {
    const entries = CatalogEntrySchema.array().parse(items.map(item => (isCard(item) ? item.entry : item)));
    const keys = items.flatMap(item => (isCard(item) ? [item.entry.identifier, item.entry.url] : []));
    if (new Set(keys).size < keys.length) throw new TypeError('Each card in a catalog needs its own name and url');
    const catalog = { specVersion: '1.0', host: HostLinksSchema.parse(options.host), extensions: options.extensions };
    return { fetch: async request => serve(request, { ...catalog, entries: withOrigin(entries, request) }, 'application/ai-catalog+json') };
}

function isCard(item: ServerCardHandler | AiCatalogEntry): item is ServerCardHandler {
    return typeof item.fetch === 'function';
}

function withOrigin(items: { url?: string }[], request: Request): object[] {
    const host = request.headers.get('host');
    const base = new URL(host ? `//${host}` : '', request.url);
    // The spec requires HTTPS outside local development, and a request that came through a TLS proxy reads as HTTP.
    if (!/^(?:(?:.+\.)?localhost|127\.0\.0\.1|\[::1\])$/.test(base.hostname)) base.protocol = 'https:';
    return items.map(item => (item.url?.startsWith('/') ? { ...item, url: base.origin + item.url } : item));
}

async function serve(request: Request, document: object, type: string): Promise<Response> {
    const cors = {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET',
        'Access-Control-Allow-Headers': 'Content-Type, If-None-Match',
        'Access-Control-Expose-Headers': 'ETag'
    };
    if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response(null, { status: request.method === 'OPTIONS' ? 204 : 405, headers: { ...cors, Allow: 'GET, HEAD, OPTIONS' } });
    }
    const body = JSON.stringify(document);
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body));
    const etag = `"${btoa(String.fromCodePoint(...new Uint8Array(hash)))}"`;
    const headers = { ...cors, 'Cache-Control': 'public, max-age=3600', ETag: etag };
    const known = request.headers.get('if-none-match');
    if (known === '*' || known?.includes(etag)) return new Response(null, { status: 304, headers });
    return new Response(request.method === 'HEAD' ? null : body, { headers: { ...headers, 'Content-Type': type } });
}
