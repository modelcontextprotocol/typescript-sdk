---
'@modelcontextprotocol/client': minor
'@modelcontextprotocol/server': minor
'@modelcontextprotocol/core': minor
'@modelcontextprotocol/server-legacy': minor
'@modelcontextprotocol/codemod': minor
---

Add opt-in HTTP/2-over-stdio transports, reachable from the Node-only `@modelcontextprotocol/client/http2Stdio`
and `@modelcontextprotocol/server/http2Stdio` subpaths.

`Http2StdioClientTransport` spawns a process and speaks cleartext HTTP/2 over its inherited `stdin`/`stdout`,
delegating every HTTP semantic to the stock `StreamableHTTPClientTransport` through an injected `FetchLike`.
`serveHttp2Stdio` serves the same pipes through `createMcpHandler`. Both own only the pipe duplex, the HTTP/2
session, and the per-stream `Request`/`Response` bridge: sessions, headers, SSE framing, the status ladder and
cancellation stay in the existing HTTP transports.

Default `stdio` framing is unchanged; nothing is advertised on the stock transports until a caller constructs
these explicitly. Replacing `stdio` with HTTP/2 framing is a separate, breaking change.
