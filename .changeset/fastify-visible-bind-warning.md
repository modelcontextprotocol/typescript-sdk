---
'@modelcontextprotocol/fastify': patch
---

`createMcpFastifyApp` now prints its warning about binding to `0.0.0.0` or `::` without `allowedHosts`. It was sent to Fastify's logger, which the app leaves disabled, so it never appeared.
