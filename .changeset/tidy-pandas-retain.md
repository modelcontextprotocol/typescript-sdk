---
'@modelcontextprotocol/client': patch
---

Fix `StreamableHTTPClientTransport` retaining per-request abort bookkeeping on the transport-lifetime signal: replace `AbortSignal.any` with a disposable manual signal bridge whose listeners are removed when the request completes or its SSE stream ends.
