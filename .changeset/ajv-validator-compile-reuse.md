---
'@modelcontextprotocol/client': patch
'@modelcontextprotocol/server': patch
---

`AjvJsonSchemaValidator` now reuses the compiled validator for a schema without an `$id` when the same schema content is passed again, instead of compiling and retaining a new validator on every `getValidator()` call. Long-running clients and servers that repeatedly validate the same schema, such as a form schema in `elicitInput`, no longer grow the Ajv engine's memory with each call.
