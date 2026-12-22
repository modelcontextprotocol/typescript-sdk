---
'@modelcontextprotocol/sdk': patch
---

Fix a memory leak in the default Ajv validator, seen when calling `listTools()` or `elicitInput()` repeatedly. A self-contained schema without a root `$id` is now freed once it is no longer in use. An `$id` nested inside such a schema is no longer visible to other schemas, so
`listTools()` rejects if another tool's `outputSchema` has a `$ref` to it.
