---
'@modelcontextprotocol/server': patch
---

The Events guide now checks who is subscribing. It and the `emit()` JSDoc used to suggest filtering on subscription arguments alone, which lets any caller receive and replay another user's events by passing that user's arguments. Runtime behavior is unchanged, so upgrading does not fix a server written that way: set `getPrincipal` and check `ctx.principal` in `check`, or for an emit-only type in both `onSubscribe` and `match`.
