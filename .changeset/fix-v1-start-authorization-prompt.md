---
'@modelcontextprotocol/sdk': patch
---

Use `searchParams.set('prompt', 'consent')` instead of `append()` in `startAuthorization` when requesting `offline_access`, preventing duplicate `prompt` query parameters when `authorization_endpoint` already carries a `prompt` parameter (RFC 6749 §3.1, fixes #3274).
