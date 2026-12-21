---
'@modelcontextprotocol/server': minor
---

The handle of a `check` event type has `checkNow(cursor)`: it runs `check` for the type's webhook subscriptions in the store, from the cursor, and delivers what it returns, on any process that shares the store, and `settled()` waits for it. One event type can now serve poll and webhook on hosts that end the process after each request, such as Cloudflare Workers: call `checkNow()` when the upstream changes, with a cursor from before the change. In a process that runs the subscription's `check` loop, the call reads from the loop's position. `registerEvent` returns the new `CheckEventHandle` for a `check` type. `checkNow()` is experimental, as the whole Events API is.
