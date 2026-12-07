---
'@modelcontextprotocol/core': patch
'@modelcontextprotocol/client': patch
'@modelcontextprotocol/server': patch
---

The package manifests now declare `sideEffects`, so bundlers can leave out the modules an app does not use. The Cloudflare Workers shim is listed as having side effects, so its schema warm-up is kept. No runtime change.
