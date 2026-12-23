---
shape: how-to
---

# Server Card

::: warning Experimental
The `@modelcontextprotocol/server/ext/server-card` subpath is experimental: it may change in a minor release while the extensions SEPs settle.
:::

## Serve the card

A **[Server Card](https://github.com/modelcontextprotocol/ext-server-card)** is a public JSON document that describes your server before a client connects.

```ts
import type { McpHandlerRequestOptions } from '@modelcontextprotocol/server';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { createServerCardHandler } from '@modelcontextprotocol/server/ext/server-card';

const buildServer = () => new McpServer({ name: 'com.example/weather', version: '1.0.0', description: 'Hourly forecasts' });

const card = createServerCardHandler(buildServer(), { url: 'https://example.com/mcp' });
const mcp = createMcpHandler(buildServer);

export default {
    fetch: (request: Request, options?: McpHandlerRequestOptions) => card(request) ?? mcp.fetch(request, options)
};
```

`card` serves the card at `/mcp/server-card` and a catalog that lists it at `/.well-known/ai-catalog.json`, and returns `undefined` for other paths. Call it ahead of your token and `Origin` checks. If your domain hosts several servers, serve your own catalog ahead of it.

On Node, pass the exported object to `toNodeHandler`.

## Add fields

The card copies the server's info; pass any card field to add or override it.

```ts
const card = createServerCardHandler(buildServer(), {
    url: 'https://example.com/mcp',
    repository: { source: 'github', url: 'https://github.com/example/weather' }
});
```

`createServerCardHandler` throws if the card is invalid: it needs a reverse-DNS `name` and a `description` of 1 to 100 characters. Keep the card consistent with the server's info, and keep secrets out of it.

## Recap

- `createServerCardHandler` serves a card and a catalog, ahead of your authentication.
- The card copies the server's info, and options add or override fields.
- An invalid card throws when you create the handler.
