---
'@modelcontextprotocol/sdk': minor
---

`McpServer` now lists tool schemas as JSON Schema 2020-12 instead of draft-07, so clients that only support 2020-12 can call them, except as below. Snapshots of `tools/list` will change.

- A schema now has no `$schema`, which makes it 2020-12 under the MCP spec. With Zod 4, `definitions` becomes `$defs`.
- A schema with a tuple, or with hand-written `$defs` on its root, stays draft-07.
- Keywords written by hand in `.meta()` are now read as 2020-12. To keep a Zod 4 schema on draft-07, end its root object with `.meta({ $schema: 'http://json-schema.org/draft-07/schema#' })`. Before Zod 4.1.13, this needs the app and the SDK to share one copy of Zod.
- A Zod 4 root that already declares 2020-12 in `.meta()` now gets `prefixItems` tuples, for which draft-07 validators, including the v1 client's default, can reject valid values.
