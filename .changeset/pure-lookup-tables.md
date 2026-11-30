---
'@modelcontextprotocol/client': patch
'@modelcontextprotocol/server': patch
---

Bundlers can now drop `specTypeSchemas`, `isSpecType`, `inputRequired` and some internal lookup tables from bundles that do not use them. No runtime change.
