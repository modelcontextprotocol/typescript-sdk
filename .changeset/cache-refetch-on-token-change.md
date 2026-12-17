---
'@modelcontextprotocol/client': patch
---

`readResource()` and the list methods refetch a cached result, including one from a shared store, once the HTTP transport's `authProvider` returns a different token on a live connection (after a refresh, for example). They now call `token()` (or an OAuth provider's `tokens()`) on a cache hit, so a slow or failing provider delays or fails the call. Clients that share a `responseCacheStore` stop reusing each other's results once their token has changed; set `cachePartition` to the user's identity to keep sharing. `'public'` results and clients that set `cachePartition` are unchanged.
