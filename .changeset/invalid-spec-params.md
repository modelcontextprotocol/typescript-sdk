---
'@modelcontextprotocol/client': patch
'@modelcontextprotocol/server': patch
---

When a request fails parameter validation for a built-in MCP method, the SDK now returns JSON-RPC error `-32602` (Invalid params). Callers that check for `-32603` (Internal error) in this case should update their error handling.
