---
'@modelcontextprotocol/express': patch
'@modelcontextprotocol/server-legacy': patch
---

The Express helper and OAuth handlers used body-parser's default, which decompresses request bodies. SDK clients do not compress request bodies, and the other adapters do not decompress them. Set `inflate: false` for consistency. A request that these parsers handle and that has a `Content-Encoding` other than `identity` now gets 415. In `createMcpExpressApp` this applies to all JSON routes of the app. To accept compressed JSON on a route, mount your own parser for it on an outer Express app, ahead of this one.
