---
'@modelcontextprotocol/client': patch
---

Client middleware on `tasks/get` (experimental) now wraps the request the client sends, so an extension can read or change a task's result. It no longer wraps a `tasks/get` the client receives on 2025-11-25: move that logic into the handler. Existing middleware on `tasks/get` may need all three parameters annotated. On a sent request it gets `RequestOptions`, so reading `ctx.mcpReq.id` throws.
