---
'@modelcontextprotocol/client': minor
---

`client.use` and a client extension's `ctx.use` (both experimental) now wrap the core requests a client sends, such as `tools/call`, instead of throwing. The middleware receives the typed request, the call's `RequestOptions` and `next`. `initialize`, `server/discover` and `subscriptions/listen` still throw, and middleware on `ping`, `tasks/*` or a custom method still wraps only the request the client receives. A wrapped list or read is cached in the client's own memory instead of `responseCacheStore`. A `Client` subclass that overrides `use` with the old signature no longer typechecks, and a `method` argument typed as a generic or as the whole `RequestMethod` union must be narrowed.
