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
import { aiCatalogResponse, serverCardResponse } from '@modelcontextprotocol/server/ext/server-card';

const buildServer = () => new McpServer({ name: 'com.example/weather', version: '1.0.0', description: 'Hourly forecasts' });
const mcp = createMcpHandler(buildServer);
const server = buildServer();

const url = 'https://example.com/mcp';
const entries = [{ identifier: 'urn:air:example.com:mcp:weather', url: `${url}/server-card` }];

export default {
    fetch(request: Request, options?: McpHandlerRequestOptions) {
        const { pathname } = new URL(request.url);
        if (pathname === '/mcp/server-card') return serverCardResponse(server, { request, url });
        if (pathname === '/.well-known/ai-catalog.json') return aiCatalogResponse(entries, { request });
        return mcp.fetch(request, options);
    }
};
```

Both functions set the CORS and caching headers, and use `request` to answer preflights and `If-None-Match`. Route `OPTIONS` as well as `GET` to them, ahead of your token and `Origin` checks. On Node, pass the exported object to `toNodeHandler`, with `onerror` to see why a card was rejected.

::: warning
The `createMcp*App` helpers apply their `Origin` check to every route. Serve these two from an outer app, or on Fastify put the hooks on the MCP route only. Both responses are publicly cacheable, so replace `Cache-Control` if you put one behind authentication.
:::

## Add fields

The card copies the server's info; pass any card field to add or override it.

```ts
serverCardResponse(server, { request, url, repository: { source: 'github', url: 'https://github.com/example/weather' } });
```

`serverCardResponse` rejects if the card is invalid: it needs a reverse-DNS `name` and a `description` of 1 to 100 characters. Keep the card consistent with the server's info, and keep secrets out of both documents.

## Build a card without a server or a request

Pass the server's info in place of the server, and leave out `request`, to get JSON for a static file or an inline catalog entry.

```ts
const card = await serverCardResponse({ name: 'com.example/weather', version: '1.0.0', description: 'Hourly forecasts' }, { url });
const catalog = await aiCatalogResponse([{ identifier: 'urn:air:example.com:mcp:weather', data: await card.json() }]);
```

A static host must send the response's CORS and `Content-Type` headers too.

## Recap

- `serverCardResponse` describes one server, from its info and your options.
- `aiCatalogResponse` lists your domain's cards, one entry per server.
- You route both, ahead of your authentication.
