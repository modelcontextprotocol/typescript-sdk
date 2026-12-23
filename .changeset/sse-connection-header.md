---
'@modelcontextprotocol/sdk': patch
---

Streamable HTTP responses no longer set `Connection: keep-alive`, so the HTTP server decides. Node now closes the socket when the request said `Connection: close`, instead of answering the next request on it with an empty `400`, and otherwise advertises its idle timeout.
