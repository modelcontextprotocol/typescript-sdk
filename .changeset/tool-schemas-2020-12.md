---
'@modelcontextprotocol/sdk': minor
---

`McpServer` now lists tool schemas as JSON Schema 2020-12 instead of draft-07, so clients that only support 2020-12 can call them, except as below. Snapshots of `tools/list` will change.

- A schema without a tuple has no `$schema`, which makes it 2020-12 under the MCP spec. With Zod 4, `definitions` becomes `$defs`.
- A Zod 4 `inputSchema` with a tuple declares 2020-12 and uses `prefixItems`. A host that checks arguments with a draft-07 validator, including this SDK's default `AjvJsonSchemaValidator`, can now reject valid arguments.
- An `outputSchema` with a tuple, and any Zod 3 schema with a tuple, stays draft-07. If a Zod 4 `outputSchema` already declares 2020-12 in its root `.meta()`, its tuples now use `prefixItems`, and v1 clients can reject valid results.
- Keywords written by hand in `.meta()` are now read as 2020-12. To keep a Zod 4 schema on draft-07, end its root object with `.meta({ $schema: 'http://json-schema.org/draft-07/schema#' })`.
