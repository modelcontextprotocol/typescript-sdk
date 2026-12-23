---
'@modelcontextprotocol/server': patch
---

`scopeChallenge` now also runs after middleware changes a request; a challenge at that point is answered as a JSON-RPC error. The callback can therefore run twice for one call, with the original `authInfo`, and must accept the params both as sent and as changed. Behind middleware, its handler receives a copy of the params, which must not be circular; class instances other than `Date`, `Map` and `Set` are not copied.
