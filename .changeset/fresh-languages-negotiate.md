---
'@modelcontextprotocol/client': minor
'@modelcontextprotocol/server': minor
---

Add SEP-2792 server-side natural-language negotiation: servers read the per-request `acceptLanguage` preference, report `contentLanguage`, reject a mismatched Streamable HTTP `Accept-Language` header with HTTP 400 / -32020, and send `Vary: Accept-Language`. Both packages export the shared language metadata constants and helpers.
