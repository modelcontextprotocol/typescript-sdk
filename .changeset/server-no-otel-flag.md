---
'@modelcontextprotocol/server': minor
---

Define `MCP_NO_OTEL` as `true` in your bundler to leave the server's OpenTelemetry instrumentation out of the bundle. In that build, `McpServer` and `Server` ignore `openTelemetry: true` and log one warning. Without the flag, nothing changes.
