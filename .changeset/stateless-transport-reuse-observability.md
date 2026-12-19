---
'@modelcontextprotocol/server': patch
'@modelcontextprotocol/node': patch
---

Report stateless transport reuse via `onerror` before rejecting in `WebStandardStreamableHTTPServerTransport.handleRequest()`, and return a JSON-RPC 2.0 `500` error response instead of an empty body when `NodeStreamableHTTPServerTransport.handleRequest()` catches a rejection from the wrapped transport.
