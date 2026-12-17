---
'@modelcontextprotocol/core': patch
'@modelcontextprotocol/core-internal': patch
'@modelcontextprotocol/client': patch
'@modelcontextprotocol/server': patch
---

`JSONValueSchema` now accepts `Infinity` and `-Infinity`, which `JSON.parse` returns for out-of-range numbers. As in v1, they can reach your code in capabilities, tool schemas and sampling metadata. A value that is not JSON now gives a `custom` issue instead of `invalid_union`. Most validation errors for spec messages are now cut after 8,192 characters.
