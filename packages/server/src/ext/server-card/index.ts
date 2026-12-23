/**
 * `@modelcontextprotocol/server/ext/server-card`: the Server Card extension (SEP-2127).
 *
 * Experimental: may change in a minor release while the extensions SEPs settle.
 *
 * @experimental
 * @module
 */

import type { ServerExtension, ServerExtensionContext } from '../../server/extension';
import { addRoute, reservePaths } from '../../server/routes';
import { serverIdentityOf } from '../../server/server';

const CARD_SCHEMA = 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json';
const CARD_TYPE = 'application/mcp-server-card+json';

/** Options for {@linkcode ServerCardExtension}. @experimental */
export interface ServerCardExtensionOptions {
    /** The public URL of the MCP endpoint, such as `https://example.com/mcp`. */
    url: string | URL;
}

/**
 * Publishes the server's info as a Server Card at `<url>/server-card`, listed in `/.well-known/ai-catalog.json`.
 * The server needs a reverse-DNS `name` and a `description`, and must be served by `createMcpHandler`.
 *
 * @experimental
 */
export class ServerCardExtension implements ServerExtension {
    static {
        reservePaths(/\/server-card$|^\/\.well-known\/ai-catalog\.json$/);
    }

    readonly id = 'io.modelcontextprotocol/server-card';
    private readonly url: URL;

    constructor(options: ServerCardExtensionOptions) {
        this.url = new URL(options.url);
        if (!/^https?:$/.test(this.url.protocol) || this.url.username || this.url.password) {
            throw new TypeError('A Server Card needs an HTTP(S) url with no username or password');
        }
    }

    setup(ctx: ServerExtensionContext): void {
        const { name, version, description = '', title, websiteUrl, icons } = serverIdentityOf(ctx.mcp.server);
        const [, namespace, shortName] = /^(?=.{3,200}$)([a-zA-Z\d.-]+)\/([\w.-]+)$/.exec(name) ?? [];
        if (!namespace) throw new TypeError(`A Server Card needs a server name like "com.example/weather", got "${name}"`);
        for (const [field, text] of Object.entries({ description, title })) {
            if (text !== undefined && !/^.{1,100}$/su.test(text))
                throw new TypeError(`A Server Card needs a ${field} of 1 to 100 characters`);
        }
        for (const link of [websiteUrl, ...(icons ?? []).map(icon => icon.src)]) {
            if (link !== undefined && !URL.canParse(link)) throw new TypeError(`A Server Card needs absolute URLs, got "${link}"`);
        }

        const path = this.url.pathname.replace(/\/?$/, '/server-card');
        const remotes = [{ type: 'streamable-http', url: this.url.href }];
        const card = { $schema: CARD_SCHEMA, name, version, description, title, websiteUrl, icons, remotes };
        const identifier = `urn:air:${namespace.split('.').toReversed().join('.')}:mcp:${shortName}`;
        const catalog = { specVersion: '1.0', entries: [{ identifier, type: CARD_TYPE, url: this.url.origin + path }] };

        addRoute(ctx.mcp.server, path, request => serve(request, card, CARD_TYPE));
        addRoute(ctx.mcp.server, '/.well-known/ai-catalog.json', request => serve(request, catalog, 'application/ai-catalog+json'));
    }
}

async function serve(request: Request, document: object, type: string): Promise<Response> {
    const body = JSON.stringify(document);
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body));
    const headers = {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET',
        'Access-Control-Allow-Headers': 'Content-Type, If-None-Match',
        'Access-Control-Expose-Headers': 'ETag',
        'Cache-Control': 'public, max-age=3600',
        'Content-Type': type,
        ETag: `"${btoa(String.fromCodePoint(...new Uint8Array(hash)))}"`
    };
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
    const known = request.headers.get('if-none-match');
    if (known === '*' || known?.includes(headers.ETag)) return new Response(null, { status: 304, headers });
    return new Response(request.method === 'HEAD' ? null : body, { headers });
}
