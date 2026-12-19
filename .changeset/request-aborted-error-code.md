---
'@modelcontextprotocol/client': minor
'@modelcontextprotocol/server': minor
---

AbortSignal cancellation now rejects with the new `SdkErrorCode.RequestAborted` (`'REQUEST_ABORTED'`) instead of `RequestTimeout`, so callers can tell a deliberate abort apart from a real timeout. Applied consistently across `request()` (pre-aborted and in-flight), the client response-cache serve path, `listen()`, and the input-required driver. Real timeouts still use `RequestTimeout`.
