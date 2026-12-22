---
'@modelcontextprotocol/client': patch
'@modelcontextprotocol/server': patch
---

Fix a memory leak in the default Ajv validator, seen when refreshing and calling tools, or calling `fromJsonSchema()` or `elicitInput()` per request. A self-contained schema without a root `$id` is now freed once it is no longer in use. An `$id` nested inside such a schema is no longer visible to other schemas.
