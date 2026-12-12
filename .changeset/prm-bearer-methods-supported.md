---
'@modelcontextprotocol/server': patch
---

Protected Resource Metadata now advertises `bearer_methods_supported: ["header"]`. The MCP authorization spec allows the access token only in the `Authorization` header, and RFC 9728 says that when the field is omitted no bearer method is implied.
