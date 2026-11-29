---
'@modelcontextprotocol/client': patch
'@modelcontextprotocol/server': patch
---

Aborting a request via `AbortSignal` now rejects with `SdkErrorCode.RequestAborted` (`REQUEST_ABORTED`) instead of `RequestTimeout`, so callers can tell a deliberate cancellation apart from a real timeout. A genuine timeout still rejects with `RequestTimeout`, including a timeout set with `AbortSignal.timeout()`. An `SdkError` passed as the abort reason is still rethrown untouched.
