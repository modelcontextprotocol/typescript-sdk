---
'@modelcontextprotocol/core-internal': patch
'@modelcontextprotocol/client': patch
'@modelcontextprotocol/server': patch
---

`ReadBuffer` and the stdio transports now read a large message in linear time. Previously every chunk recopied and rescanned all of the message received so far.
