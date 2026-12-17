---
'@modelcontextprotocol/client': patch
---

On Windows, a variable in `StdioClientTransport`'s `env` now replaces the inherited one whatever its casing. Previously `env: { Path: '...' }` never reached the server, which got the parent's `PATH`. Such a value now becomes the server's whole `PATH`, as `env: { PATH: '...' }` already did. A server whose command is not on that `Path` no longer starts, and `%PATH%` is not expanded, so append `process.env.PATH` yourself. If `env` has both spellings, `PATH` still wins.
