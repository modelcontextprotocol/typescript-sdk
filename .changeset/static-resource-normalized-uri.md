---
'@modelcontextprotocol/server': patch
---

`McpServer` can now read a static resource whose URI changes under URL normalization, such as `https://example.com` or `file:///Q3 report.md`. These resources were listed, but `resources/read` answered "Resource not found" or fell through to a matching template.
