---
'@modelcontextprotocol/client': patch
---

`client.use` and a client extension's `ctx.use` (both experimental) now wrap the core requests a client sends, such as `tools/call`, instead of throwing. The middleware receives the typed request, the call's `RequestOptions` and `next`. `initialize`, `server/discover` and `subscriptions/listen` still throw, and middleware on `ping`, `tasks/*` (except `tasks/get`) or a custom method still wraps only the request the client receives. A wrapped list or read is cached in the client's own memory instead of `responseCacheStore`. `use` is now overloaded, so a function that replaces it, or middleware passed through a generic helper or with an `any` method, may need its parameters annotated.
