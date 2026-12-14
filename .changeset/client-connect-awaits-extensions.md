---
'@modelcontextprotocol/client': patch
---

Wait for async `ClientExtension.setup()` promises at the start of `Client.connect()`, before running negotiated `server/discover` probes. Previously negotiated connections (`versionNegotiation: { mode: 'auto' }` or `{ pin }`) sent `server/discover` before awaiting extension setup, omitting async `ctx.capability()` settings from the probe envelope and starting the transport even when extension setup rejected.
