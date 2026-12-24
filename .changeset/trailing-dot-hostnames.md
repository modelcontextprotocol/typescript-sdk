---
'@modelcontextprotocol/server': patch
---

Accept trailing-dot hostnames (for example `localhost.`) in Host and Origin header validation, matching them against the allowlist entry without the trailing dot.
