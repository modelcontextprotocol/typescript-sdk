---
'@modelcontextprotocol/client': patch
---

Fixed the capability-lenient list methods so `listTools()`, `listPrompts()`, `listResources()`, and `listResourceTemplates()` reject with `Not connected` before connect and after close. The connectivity check now runs before the empty-capability fallback and response-cache lookup, so a closed client cannot silently return an empty or cached list.
