---
'@modelcontextprotocol/client': patch
---

The error for pinning a protocol version older than 2026-07-28 now shows the option in the shape the client reads, `versionNegotiation: { mode: { pin: '…' } }`. It used to leave out `mode`, and the client ignores a `pin` outside `mode`.
