---
'@modelcontextprotocol/client': minor
---

Client middleware on `tasks/get` (experimental) now wraps the request the client sends, so an extension can read or change a task's result. Before 2026-07-28, a client with a `tasks/get` handler or a `fallbackRequestHandler` still wraps the request the client receives. Existing middleware on `tasks/get` may need all three parameters annotated. On a sent request it gets `RequestOptions`, so reading `ctx.mcpReq.id` throws.
