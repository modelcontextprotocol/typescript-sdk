---
'@modelcontextprotocol/sdk': patch
---

Validation errors for core protocol messages no longer list every invalid item. Once an array or record has ten issues, its remaining items are not reported. OAuth, extension and your own schemas are unchanged.
