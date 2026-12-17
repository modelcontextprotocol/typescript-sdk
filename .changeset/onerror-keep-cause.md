---
'@modelcontextprotocol/core-internal': patch
'@modelcontextprotocol/client': patch
'@modelcontextprotocol/server': patch
---

The errors reported to `onerror` for a throwing notification handler, a dropped SSE stream, a failed reconnect, or a response or cancellation that could not be sent now carry the original error as `cause`. Their messages are unchanged.
