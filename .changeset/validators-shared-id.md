---
'@modelcontextprotocol/client': patch
'@modelcontextprotocol/server': patch
---

The Ajv validator checks each value against its own schema when several schemas carry the same `$id`. It used to check them all against the first one it compiled, so a valid value could be rejected and an invalid one accepted. A schema that fails to compile no longer makes every later schema with its `$id` fail too.
