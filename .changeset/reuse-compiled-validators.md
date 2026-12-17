---
'@modelcontextprotocol/sdk': patch
---

Compile unchanged JSON Schemas without `$id` once in `AjvJsonSchemaValidator`, so repeated `tools/list` calls no longer grow the heap
