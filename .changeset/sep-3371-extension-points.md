---
'@modelcontextprotocol/client': minor
'@modelcontextprotocol/server': minor
---

Add the remaining SEP-3371 extension points, all experimental. `useOutgoing` wraps any request a client or server sends, `useNotification` wraps any notification sent or received, and a server's `use` now accepts `subscriptions/listen`. Extension contexts also gain `setNotificationHandler`, `requireCapability` and `extensionIds`, so a hand-built context needs the new members.

Two experimental behaviours change, as the SEP requires: `_meta` that `use` middleware changes on a received request now reaches the handler's `ctx.mcpReq._meta`, and an extension's `ctx.setRequestHandler` throws for a name that already has a notification handler. `McpServer` also reports a failed list-changed notification to `onerror` instead of leaving an unhandled rejection.
