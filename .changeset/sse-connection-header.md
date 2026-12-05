---
'@modelcontextprotocol/server': patch
---

SSE responses no longer set `Connection: keep-alive`, so the HTTP server decides whether the connection stays open. Before, a request sent with `Connection: close` that got an SSE response left the socket open, and the client's next request on it got a bare `400 Bad Request` from Node's HTTP parser.
