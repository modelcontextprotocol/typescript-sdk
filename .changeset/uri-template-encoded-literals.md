---
'@modelcontextprotocol/core-internal': patch
'@modelcontextprotocol/client': patch
'@modelcontextprotocol/server': patch
---

`UriTemplate.match()` now also accepts the percent-encoded form of spaces and non-ASCII characters in a template's literal text, except between two variables in the same path segment. A resource template such as `file:///docs/café/{name}` was listed, but `resources/read` answered "Resource not found" or fell through to a later template. The first template's callback and `scopeChallenge` now apply instead of the later one's.
