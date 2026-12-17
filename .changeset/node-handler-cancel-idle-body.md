---
'@modelcontextprotocol/node': patch
---

`toNodeHandler` now cancels a session's response stream as soon as the client disconnects. The stream used to stay registered until its next keep-alive, so a reconnecting client got `409` and could stop receiving notifications. A session's dropped POST stream is also noticed at once: a `WebStandardStreamableHTTPServerTransport` without an `eventStore` reports the undeliverable response to `onerror`.
