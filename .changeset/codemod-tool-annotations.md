---
'@modelcontextprotocol/codemod': patch
---

Keep the annotations of `.tool(name, annotations, cb)` and `.tool(name, description, annotations, cb)` under `annotations` instead of wrapping them in `inputSchema: z.object(...)`.
