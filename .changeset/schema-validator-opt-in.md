---
'@modelcontextprotocol/client': minor
'@modelcontextprotocol/server': minor
---

Add `SchemaValidator`, an opt-in JSON Schema validator, at the `validators/schema` subpath. It words its errors as Ajv does and runs with or without `eval`, including in Cloudflare Workers. Pass it as `jsonSchemaValidator` or as the second argument of `fromJsonSchema()`. The default validators are unchanged.
