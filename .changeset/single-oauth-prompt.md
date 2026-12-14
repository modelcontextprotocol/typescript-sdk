---
'@modelcontextprotocol/client': patch
---

Stop sending `prompt` twice when the scope includes `offline_access` and the authorization endpoint already has a `prompt` in its query. `prompt=consent` now replaces the endpoint's value. Set `skipOfflineAccessConsentPrompt` to keep the endpoint's value instead.
