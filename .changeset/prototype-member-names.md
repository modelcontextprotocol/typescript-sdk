---
'@modelcontextprotocol/server': patch
---

`McpServer` treats names that are `Object.prototype` members, such as `toString`, `constructor` and `__proto__`, like any other name. `tools/call` and `prompts/get` with such an unregistered name now answer `not found` instead of `disabled`, and tools, prompts and resource templates can be registered under these names instead of throwing `already registered`.
