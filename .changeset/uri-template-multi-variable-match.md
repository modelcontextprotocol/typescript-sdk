---
'@modelcontextprotocol/core-internal': patch
'@modelcontextprotocol/client': patch
'@modelcontextprotocol/server': patch
---

`UriTemplate.match()` now extracts every variable of an `{a,b}` expression, and `expand()` writes a comma inside one of its values as `%2C`. With the template `data://users/{id,format}`, reading `data://users/42,json` answered "Resource not found" or fell through to a later template; the first template's callback and `scopeChallenge` now apply. If another expression in the template also accepts commas, as in `{a,b}.{+c}`, a URI with a comma may be divided between the variables differently than before.
