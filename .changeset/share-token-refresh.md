---
'@modelcontextprotocol/client': patch
---

Parallel requests that use one OAuth provider object now share one token refresh and its outcome. Each used to send the same refresh token, which could sign the user out at an authorization server that rotates refresh tokens. A 401 that arrives after the refresh is retried with the new access token. A call that arrives once a refresh has run for 30 seconds starts a new one, and a call that has waited 60 seconds for one rejects with `SdkErrorCode.RequestTimeout`. `auth()` now also calls the provider's `tokens()` without a context argument, as the transports do. Only the first call runs `saveTokens()` or `redirectToAuthorization()`, so `tokens()` must return what another call saved. Separate provider objects and separate processes are not coordinated.
