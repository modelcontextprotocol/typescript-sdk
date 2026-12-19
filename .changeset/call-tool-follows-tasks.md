---
'@modelcontextprotocol/client': patch
---

With `TasksClientExtension` installed, `client.callTool` now waits for a task and returns its result, instead of throwing `UnsupportedResultType` while the task kept running. Pass `maxTotalTimeout` or `signal` to limit the wait. `tasks.callTool` still returns the task handle.
