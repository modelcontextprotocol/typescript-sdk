---
'@modelcontextprotocol/sdk': patch
---

Dynamic client registration responses now keep `registration_access_token` and `registration_client_uri` (RFC 7592), and a response without `redirect_uris` is accepted and yields `[]`. Invalid values for the two RFC 7592 fields are omitted instead of failing the registration.

`registration_access_token` is a credential. Like `client_secret`, it is now passed to `saveClientInformation()` and returned to clients of `ProxyOAuthServerProvider`.
