---
'@modelcontextprotocol/node': patch
---

Make the streamable HTTP SSE tests chunk-tolerant: the batch-response and notification-replay tests now keep reading the SSE stream until the expected event arrives instead of assuming every event arrives in a single fetch chunk.
