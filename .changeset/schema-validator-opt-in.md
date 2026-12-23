---
'@modelcontextprotocol/client': minor
'@modelcontextprotocol/server': minor
---

Add `SchemaValidator`, an opt-in JSON Schema validator, at the `validators/schema` subpath. Its error messages are based on Ajv's, and it runs with or without `eval`, including in Cloudflare Workers. Pass it as `jsonSchemaValidator` or as the second argument of `fromJsonSchema()`. Ajv and `@cfworker/json-schema` remain the defaults.
