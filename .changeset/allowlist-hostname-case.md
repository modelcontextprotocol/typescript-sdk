---
'@modelcontextprotocol/server': patch
---

`validateHostHeader` and `validateOriginHeader` now match hostnames regardless of case, and so do the Express, Hono, Fastify and Node helpers built on them. Previously an allowlist entry with a capital letter, such as `DESKTOP-7QK2`, matched no `Host` header or website origin, so those requests got `403`.
