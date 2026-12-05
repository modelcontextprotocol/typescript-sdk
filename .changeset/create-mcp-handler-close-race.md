---
'@modelcontextprotocol/server': patch
---

Abort in-flight modern requests in `createMcpHandler` with HTTP `499` when `handler.close()` runs while awaiting `factory()`, `extensionsSettled()`, or `findScopeChallenge()`, tearing down any produced server instance (including `onclose` hooks) without opening a `subscriptions/listen` stream or invoking request handlers.
