---
'@modelcontextprotocol/core-internal': patch
'@modelcontextprotocol/client': patch
'@modelcontextprotocol/server': patch
---

Fix two endless error loops when reading stdio. `ReadBuffer` now accepts string chunks, so `StdioServerTransport` works after `stdin.setEncoding('utf8')`. With `maxBufferSize` raised above `buffer.constants.MAX_STRING_LENGTH`, a line too long for a string is now reported to `onerror` once and skipped.
