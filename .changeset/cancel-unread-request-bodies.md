---
'@modelcontextprotocol/server': patch
---

Cancel unread request streams when rejecting oversized POSTs and release unused body copies in `createMcpHandler`.
