---
'@modelcontextprotocol/node': patch
---

`toNodeHandler` now cancels the response body as soon as the client disconnects. A session's GET stream used to stay registered until its next keep-alive, so a reconnecting client got `409` and could stop receiving notifications. A dropped POST stream is also noticed at once: a `WebStandardStreamableHTTPServerTransport` without an `eventStore` reports the undeliverable response to `onerror`. Under `createMcpHandler`, a 2025-era request's `ctx.mcpReq.signal` now aborts reliably, after which `ctx.mcpReq.notify()` rejects, so await or catch it.
