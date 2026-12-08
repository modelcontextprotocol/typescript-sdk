---
'@modelcontextprotocol/server': minor
---

Tool results can now be type-checked against a tool's `outputSchema`. `ToolCallback` takes an optional second type parameter: a callback typed `ToolCallback<typeof inputSchema, typeof outputSchema>` must return `structuredContent` that matches the schema in every successful result. `isError: true` results, input-required results and schemas with an `unknown` output type are not checked. `registerTool` still accepts every callback it accepted before, and runtime output validation is unchanged.

New exported types: `ToolResultFor`, `ToolStructuredContent`, `ToolResultWithStructuredContent`, `ToolErrorResult`.
