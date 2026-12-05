---
'@modelcontextprotocol/server': patch
---

In stateless Streamable HTTP mode (`sessionIdGenerator: undefined`), a server-to-client request that is not tied to an incoming request, such as `server.createMessage()`, now rejects at once instead of being dropped, which left the tool call hanging until the client timed out.
