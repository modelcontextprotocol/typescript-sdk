---
shape: how-to
---

# Server Card

::: warning Experimental
The `@modelcontextprotocol/server/ext/server-card` subpath is experimental: it may change in a minor release while the extensions SEPs settle.
:::

## Serve the card and the catalog

A **[Server Card](https://github.com/modelcontextprotocol/ext-server-card)** is a public JSON document that describes one server before a client connects. Clients find it through your domain's **AI Catalog**, which points to each server's card.

```ts
import type { McpHandlerRequestOptions } from '@modelcontextprotocol/server';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { createAiCatalogHandler, createServerCardHandler } from '@modelcontextprotocol/server/ext/server-card';

const buildServer = () => new McpServer({ name: 'com.example/weather', version: '1.0.0', description: 'Hourly forecasts' });

const mcp = createMcpHandler(buildServer);
const card = createServerCardHandler(buildServer());
const catalog = createAiCatalogHandler([card]);

export default {
    fetch(request: Request, options?: McpHandlerRequestOptions) {
        const { pathname } = new URL(request.url);
        if (pathname === '/mcp/server-card') return card.fetch(request);
        if (pathname === '/.well-known/ai-catalog.json') return catalog.fetch(request);
        return mcp.fetch(request, options);
    }
};
```

Both handlers set the CORS and caching headers, and answer preflights and `If-None-Match`. Route `OPTIONS` as well as `GET` to them, ahead of your token and `Origin` checks. On Node, mount them like `mcp`, with `toNodeHandler(card)`.

::: warning
The `createMcp*App` helpers apply their `Origin` check to every route. Serve these two from an outer app, or on Fastify put the hooks on the MCP route only. Both responses are publicly cacheable, so replace `Cache-Control` if you put one behind authentication.
:::

## Override the URLs

The MCP URL defaults to `/mcp` on the request's host, over HTTPS except on localhost. The catalog links to that URL plus `/server-card`. Pass `url` if MCP is served anywhere else.

```ts
createServerCardHandler(buildServer(), { url: '/weather' });
createServerCardHandler(buildServer(), { url: 'https://api.example.com/mcp' });
createAiCatalogHandler([{ ...card.entry, url: 'https://cdn.example.com/weather.json' }]);
```

The default trusts the `Host` header and never reads `X-Forwarded-Host`. Pass a full URL behind a shared cache or a proxy that rewrites `Host`, when the catalog is on another host, or for plain HTTP beyond localhost.

## Add fields

The card copies the server's info, which you can also pass in place of the server. Pass any card field to add or override it.

```ts
createServerCardHandler(buildServer(), { repository: { source: 'github', url: 'https://github.com/example/weather' } });
```

`createServerCardHandler` throws if the card is invalid: it needs a reverse-DNS `name` and a `description` of 1 to 100 characters. Keep the card consistent with the server's info, and keep secrets out of both documents.

## Get the card as JSON

Call the handler yourself to get JSON for a static file or an inline catalog entry. On Cloudflare Workers, do this inside a request.

```ts
const response = await card.fetch(new Request('https://example.com'));
const inline = createAiCatalogHandler([{ identifier: card.entry.identifier, data: await response.json() }]);
```

A static host must send the response's CORS and `Content-Type` headers too.

## Recap

- `createServerCardHandler` describes one server, from its info and your options.
- `createAiCatalogHandler` lists your domain's cards, one entry per server.
- You route both, ahead of your authentication.
