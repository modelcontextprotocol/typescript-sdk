---
'@modelcontextprotocol/client': patch
---

Parallel requests for one resource that use one OAuth provider object now share one token refresh, and a request for another resource waits, then refreshes in turn. Each used to send the same refresh token, which could sign the user out at an authorization server that rotates refresh tokens. Separate provider objects and separate processes are not coordinated.

- Waiting calls get the first call's outcome, including a server or network failure, and only that call runs `redirectToAuthorization()`. If its token request is aborted, waiting calls with a different `fetch` try again. Calls that arrive once its sign-in has opened do not wait for it.
- If `tokens()` does not return what the first call saved, as with a per-request or lagging store, a waiting call refreshes for itself. When the refresh token was rotated it does not, and its request fails with a 401.
- A 401 that arrives after the refresh is retried with the new access token. If that one is rejected too, the request fails and the next one refreshes.
- A call that arrives once a refresh has run for 30 seconds starts a new one. A call that has waited 60 seconds, other than for a sign-in, rejects with `SdkErrorCode.RequestTimeout`, which `withOAuth` reports as `UnauthorizedError`.
