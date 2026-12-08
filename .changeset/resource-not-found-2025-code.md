---
'@modelcontextprotocol/server': patch
---

A request handler that throws a `ProtocolError` with code `-32002` (resource not found) now sends `-32002` on sessions that negotiated `2025-11-25` or earlier, as that revision's spec documents and as the v1.x SDK did. On `2026-07-28` sessions it is still sent as `-32602`. `McpServer`'s own `resources/read` miss and `ResourceNotFoundError` are unchanged and send `-32602` on every revision.
