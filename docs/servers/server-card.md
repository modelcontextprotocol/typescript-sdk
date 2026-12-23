---
shape: how-to
---

# Server Card (extension)

::: warning Experimental
The `@modelcontextprotocol/server/ext/server-card` subpath is experimental: it may change in a minor release while the extensions SEPs settle.
:::

## Install the extension

A **[Server Card](https://github.com/modelcontextprotocol/ext-server-card)** is a public JSON document that describes your server before a client connects.

```ts
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { ServerCardExtension } from '@modelcontextprotocol/server/ext/server-card';

const info = { name: 'com.example/weather', version: '1.0.0', description: 'Hourly forecasts' };
const card = new ServerCardExtension({ url: 'https://example.com/mcp' });

export default createMcpHandler(() => new McpServer(info, { extensions: [card] }), { onerror: console.error });
```

The handler serves the card at `/mcp/server-card`, and a catalog that lists it at `/.well-known/ai-catalog.json`. Behind a router, send both paths to the handler unchanged, ahead of any `isLegacyRequest` branch. If your domain hosts several servers, serve your own catalog instead.

For those paths your factory runs without `authInfo`, and the card publishes `info` and `url`. Use a reverse-DNS `name`, absolute URLs, and 1 to 100 characters for `description` and any `title`. Otherwise `new McpServer` throws, which fails MCP requests too.

::: tip
Import the extension at the top of your module, not lazily inside the factory.
:::

## Keep the card public

Clients fetch the card without credentials, from any origin. If you check tokens or `Origin`, serve the card from a second handler with nothing else registered, and keep your own ([`secured`](../serving/web-standard.md) here) behind those checks.

```ts
const discovery = createMcpHandler(() => new McpServer(info, { extensions: [card] }));
const publicPaths = new Set(['/mcp/server-card', '/.well-known/ai-catalog.json']);

export default {
    fetch: (request: Request) => (publicPaths.has(new URL(request.url).pathname) ? discovery : secured).fetch(request)
};
```

::: warning
Never exempt these paths from authentication on the handler that has your tools: it answers an MCP `POST` on every path.
:::

## Recap

- `ServerCardExtension` serves a card and a catalog through `createMcpHandler`.
- The card copies the server's info, which needs a reverse-DNS name and a description.
- With authentication, serve the card from a handler with nothing else registered.
