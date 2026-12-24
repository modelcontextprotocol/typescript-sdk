---
'@modelcontextprotocol/client': patch
---

`StreamableHTTPClientTransport.close()` now cancels every pending SSE reconnection, not only the most recently scheduled one.
