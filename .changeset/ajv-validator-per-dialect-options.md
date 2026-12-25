---
'@modelcontextprotocol/core-internal': minor
'@modelcontextprotocol/client': minor
'@modelcontextprotocol/server': minor
---

`AjvJsonSchemaValidator` now accepts `{ options }` (for example `new AjvJsonSchemaValidator({ options: { useDefaults: true } })`) to forward AJV options to each lazily-created dialect engine (`Ajv2020`, `Ajv2019`, and draft-07 `Ajv`) while keeping `$schema` dispatch and `ajv-formats`. Caller `options` override the SDK defaults, and entries in `options.formats` are registered after `ajv-formats` so they can add or override formats. Passing a pre-configured `Ajv` instance directly works as before.
