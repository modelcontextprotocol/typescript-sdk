---
'@modelcontextprotocol/client': patch
---

Parallel requests that use one OAuth provider object now share one token refresh. Each used to send the same refresh token, which could sign the user out at an authorization server that rotates refresh tokens. Separate provider objects and separate processes are not coordinated.

- Waiting calls get the first call's outcome, failures included. Only that call runs `saveTokens()` or `redirectToAuthorization()`, so `tokens()` must return what another call saved, or the waiting requests fail with a 401.
- A 401 that arrives after the refresh is retried with the new access token. If that one is rejected too, the request fails and the next one refreshes.
- A call that arrives once a refresh has run for 30 seconds starts a new one. A call that has waited 60 seconds, including for a `redirectToAuthorization()` that blocks, rejects with `SdkErrorCode.RequestTimeout`, which `withOAuth` reports as `UnauthorizedError`.
