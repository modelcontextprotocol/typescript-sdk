---
'@modelcontextprotocol/server': patch
---

`requireBearerAuth` and `bearerAuthChallengeResponse` now return instances of the global `Response` on hosts that replace it.
