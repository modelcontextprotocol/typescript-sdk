---
'@modelcontextprotocol/server': patch
---

`Server.createMessage` now refuses `includeContext: "thisServer"` and `"allServers"` unless the client declared the `sampling.context` capability.
