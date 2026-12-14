---
'@modelcontextprotocol/client': minor
'@modelcontextprotocol/server': minor
---

Add the remaining SEP-3371 extension points (experimental): `useOutgoing`, `useNotification`, `getExtensionIds`, `ctx.setNotificationHandler` and `ctx.requireCapability`. `use` can now wrap `subscriptions/listen` on a server.

Four behaviours change for code that already uses extensions or middleware:

- `ctx.mcpReq._meta` follows a request whose `_meta` middleware replaced.
- Middleware can no longer change a request's `id` or `method`.
- `ctx.setRequestHandler` throws for a name that already has a notification handler.
- A client waits for async extension setups before it sends the version probe.
