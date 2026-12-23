---
'@modelcontextprotocol/client': patch
---

Report an error thrown by a `listChanged` `onChanged` callback on `Client.onerror`, with the original error as `cause`. Previously, with `autoRefresh`, a callback that threw after a successful refresh was called again with its own error as if the refresh had failed. An error thrown from that second call, after a failed refresh, or without `autoRefresh` became an unhandled promise rejection. Without an `onerror` handler the error is now silent.
