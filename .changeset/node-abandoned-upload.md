---
'@modelcontextprotocol/node': patch
---

`toNodeHandler` no longer treats a client that disconnects before its request body has been read as a server failure. It does not call `onerror`, and sets status `499` instead of `500`.
