---
'@modelcontextprotocol/core-internal': patch
'@modelcontextprotocol/client': patch
'@modelcontextprotocol/server-legacy': patch
---

OAuth discovery, registration and token responses now treat a top-level `null` member as absent, so authorization servers such as Ory Hydra that write unset optional fields as `null` no longer fail schema validation.
