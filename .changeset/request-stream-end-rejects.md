---
'@modelcontextprotocol/client': patch
---

A request over Streamable HTTP now rejects with `CONNECTION_CLOSED` as soon as its SSE response stream ends or errors without a response and cannot be resumed. It used to stay pending until the request timeout.
