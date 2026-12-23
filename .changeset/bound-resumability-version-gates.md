---
'@modelcontextprotocol/sdk': patch
---

The Streamable HTTP server transport no longer sends a priming event or provides the `closeSSEStream` and `closeStandaloneSSEStream` callbacks for an `initialize` request whose `protocolVersion` it does not support. Supported versions behave as before.
