---
'@modelcontextprotocol/client': patch
'@modelcontextprotocol/server': patch
---

fix(validators): cache compiled Ajv validators so schemas without `$id` are not recompiled on every `getValidator()` call

`AjvJsonSchemaValidator.getValidator()` compiled a fresh schema on every call for
schemas that do not declare an `$id`. Ajv keeps every schema it compiles, so a
long-lived client or server that validates many distinct tool input schemas
retains one compiled validator per call and grows without bound.

The compiled validator is now cached by schema content, and the cache key is
computed from the schema source rather than the schema object identity, so an
in-place mutation of a schema produces a new entry instead of reusing a stale
validator.
