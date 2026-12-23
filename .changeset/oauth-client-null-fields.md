---
'@modelcontextprotocol/sdk': patch
---

Accept `null` for optional OAuth client metadata fields (`contacts`, `policy_uri`, `logo_uri`, and `tos_uri`) and treat them as absent. Some OAuth providers such as Ory Hydra include `null` for unset optional fields in dynamic client registration responses, which previously
caused registration to fail with a Zod validation error.
