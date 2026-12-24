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
const url = 'https://example.com/mcp';
const card = createServerCardHandler(buildServer(), { url });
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

## Host the card elsewhere

`url` is the full public URL of your MCP endpoint, and the catalog links to it plus `/server-card`. To link somewhere else, override the card's entry.

```ts
createAiCatalogHandler([{ ...card.entry, url: 'https://cdn.example.com/weather.json' }]);
```

## Add fields

The card copies the server's info, which you can also pass in place of the server. Pass any card field to add or override it.

```ts
createServerCardHandler(buildServer(), { url, repository: { source: 'github', url: 'https://github.com/example/weather' } });
```

`createServerCardHandler` throws if the card is invalid: it needs a reverse-DNS `name` and a `description` of 1 to 100 characters. Keep the card consistent with the server's info, and keep secrets out of both documents.

## Get the card as JSON

Call the handler yourself to get JSON for a static file or an inline catalog entry. On Cloudflare Workers, do this inside a request.

```ts
const response = await card.fetch(new Request(url));
const inline = createAiCatalogHandler([{ identifier: card.entry.identifier, data: await response.json() }]);
```

A static host must send the response's CORS and `Content-Type` headers too.

## Recap

- `createServerCardHandler` describes one server, from its info and your options.
- `createAiCatalogHandler` lists your domain's cards, one entry per server.
- You route both, ahead of your authentication.
