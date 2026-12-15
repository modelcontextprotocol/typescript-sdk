---
'@modelcontextprotocol/sdk': patch
---

Preserve explicit `listChanged: false` declared in the `McpServer` constructor for tools, resources, and prompts instead of overwriting it with `true` when internal handlers register capabilities.
