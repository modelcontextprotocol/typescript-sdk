---
'@modelcontextprotocol/server': patch
---

`serveStdio` now completes a `subscriptions/listen` request whose honored filter is empty right after the acknowledgement, matching `createMcpHandler`. Such a listen no longer stays open forever or counts against `maxSubscriptions`.
