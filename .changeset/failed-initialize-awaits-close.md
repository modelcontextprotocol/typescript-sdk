---
'@modelcontextprotocol/core-internal': patch
'@modelcontextprotocol/client': patch
'@modelcontextprotocol/server': patch
---

When the `initialize` handshake fails, for example because the server answers with a protocol version the client does not support, `Client.connect()` now waits for the transport's `close()` to settle before it rejects with the handshake error. An error from that close is ignored. Previously the close was started but not awaited, so a `connect()` retried straight away on a `StdioClientTransport` could fail with `Connection closed` when the first server process exited. A failed `connect()` can now take as long as the transport's `close()` does.

A `Client` or `Server` now ignores a close event from a transport it is no longer connected to. Previously a late close from an earlier transport cleared the current connection and rejected its in-flight requests.
