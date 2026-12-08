---
'@modelcontextprotocol/client': patch
---

`callTool` with `allowInputRequired: true` returns an `input_required` result for a tool that declares an `outputSchema`, instead of throwing that the tool did not return structured content. Complete results still validate against the schema.
