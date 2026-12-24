---
'@modelcontextprotocol/codemod': patch
---

Find workspace members when `pnpm-workspace.yaml` lists its `packages` entries without indentation (`packages:` followed by `- 'packages/*'` at column 0). Previously those entries were skipped, so the members' manifests were left out of the migration report.
