---
'@modelcontextprotocol/client': patch
---

Do not retry a `use_dpop_nonce` challenge in `executeTokenRequest` or `withDpop` when the `DPoP-Nonce` response header is missing or blank, and drain the first 400 response body in `executeTokenRequest` before retrying with a fresh nonce.
