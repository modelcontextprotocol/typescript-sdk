---
'@modelcontextprotocol/server': patch
---

An `inputResponses` entry keyed `__proto__` now reaches the handler as an ordinary entry of `ctx.mcpReq.inputResponses`, instead of becoming that object's prototype.
