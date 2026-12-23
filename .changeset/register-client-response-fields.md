---
'@modelcontextprotocol/core': patch
'@modelcontextprotocol/client': patch
---

Dynamic client registration now keeps RFC 7592 registration fields and other unknown fields in the registration response, and accepts responses without `redirect_uris` for non-redirect grants.
