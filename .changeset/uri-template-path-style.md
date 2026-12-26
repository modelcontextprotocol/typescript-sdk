---
'@modelcontextprotocol/core-internal': patch
'@modelcontextprotocol/client': patch
'@modelcontextprotocol/server': patch
---

`UriTemplate` now supports RFC 6570 path-style expressions such as `{;lang,version}`, which expand to `;lang=en;version=2` and match back into `lang` and `version`. Before, the `;` became part of the first variable name, so a resource template using one received no `lang` value. A list with zero members is now undefined (RFC 6570 section 2.3), so `{/segments}`, `{?tags}` and `{.list}` given `[]` expand to nothing instead of `/`, `?tags=` and `.`.
