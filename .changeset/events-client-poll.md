---
'@modelcontextprotocol/client': minor
---

`EventsClientExtension.poll()` fetches one page of events and returns it, sending the same `Mcp-Param` headers as `subscribe()`. The caller keeps the cursor.
