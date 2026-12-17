---
'@modelcontextprotocol/server': patch
---

On connections that predate 2026-07-28, a non-string `requestState` (such as `null`) on `tools/call`, `prompts/get` or `resources/read` is now ignored instead of answered with `-32602`, and the handler reads no state. A string still goes through `requestState.verify`, and 2026-07-28 requests are unchanged.
