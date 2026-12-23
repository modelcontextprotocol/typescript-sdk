---
'@modelcontextprotocol/client': minor
'@modelcontextprotocol/server': minor
---

Add the remaining SEP-3371 extension points, all experimental. On a client or server, `useIncoming` wraps any request or notification received, including `subscriptions/listen`, and `useOutgoing` wraps any that is sent. `use` is deprecated in favour of `useIncoming`. A list or read that a client wraps is cached in its own memory instead of `responseCacheStore`. Extension contexts gain both hooks, `setNotificationHandler`, `requireCapability` and `extensionIds`, so a hand-built context needs the new members.

Two experimental behaviours change, as the SEP requires: `_meta` that middleware changes on a received request now reaches the handler's `ctx.mcpReq._meta`, and an extension's `ctx.setRequestHandler` throws for a name that already has a notification handler. `McpServer` also reports a failed list-changed notification to `onerror` instead of leaving an unhandled rejection.
