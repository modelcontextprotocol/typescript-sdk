# `@modelcontextprotocol/hono`

Hono adapters for the MCP TypeScript server SDK.

This package is a thin Hono integration layer for [`@modelcontextprotocol/server`](https://github.com/modelcontextprotocol/typescript-sdk/tree/main/packages/server).

It does **not** implement MCP itself. Instead, it helps you:

- create a Hono app with sensible defaults for MCP servers
- parse JSON request bodies and expose them as `c.get('parsedBody')` for Streamable HTTP transports
- add DNS rebinding protection via Host header validation (recommended for localhost servers)

## Install

```bash
npm install @modelcontextprotocol/server @modelcontextprotocol/hono hono
```

## Exports

- `mcp(factory, options?)`
- `createMcpHonoApp(options?)`
- `hostHeaderValidation(allowedHostnames)`
- `localhostHostValidation()`

## Usage

### Add MCP to an existing app

```ts
import { mcp } from '@modelcontextprotocol/hono';
import { McpServer } from '@modelcontextprotocol/server';
import { Hono } from 'hono';

const createServer = () => new McpServer({ name: 'my-server', version: '1.0.0' });

const app = new Hono();
app.all('/mcp', mcp(createServer));
```

The route accepts only localhost `Host` and `Origin` headers by default: pass `allowedHosts` when you deploy. Browser clients also need their hostname in `allowedOrigins`, and Hono's `cors()`. To forward auth, type the app as `Hono<{ Variables: { authInfo: AuthInfo } }>` and call `c.set('authInfo', authInfo)` in earlier middleware.

### Streamable HTTP endpoint (Hono)

```ts
import { McpServer, WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/server';
import { createMcpHonoApp } from '@modelcontextprotocol/hono';

const app = createMcpHonoApp();
app.all('/mcp', async c => {
    // Stateless example: create a server and a transport per request.
    const server = new McpServer({ name: 'my-server', version: '1.0.0' });
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await server.connect(transport);
    return transport.handleRequest(c.req.raw, { parsedBody: c.get('parsedBody') });
});
```

### Host header validation (DNS rebinding protection)

```ts
import { localhostHostValidation } from '@modelcontextprotocol/hono';

const app = createMcpHonoApp();
app.use('*', localhostHostValidation());
```
