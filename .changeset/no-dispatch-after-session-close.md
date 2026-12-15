---
'@modelcontextprotocol/server': patch
---

The Streamable HTTP server transport now answers `404 Session not found` when the session closes while a POST waits on a `scopeChallenge` callback or on storing its priming event. Before, the first could run the handler on the closed session and leave the response open, and the second was answered with `400 Parse error`. A callback or event store that throws is answered as before.
