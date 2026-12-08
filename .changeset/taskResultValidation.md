---
'@modelcontextprotocol/server': patch
'@modelcontextprotocol/core-internal': patch
---

Validate a task-augmented `tools/call` result against the era's `CreateTaskResult` schema instead of rejecting it with `-32602 Invalid tools/call result`, so a server that implements the 2025-11-25 core tasks path can answer with `{ task: { … } }`. `HandlerResultTypeMap['tools/call']` accepts `CreateTaskResult` so a typed handler can return it.
