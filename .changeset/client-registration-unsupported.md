---
'@modelcontextprotocol/client': patch
---

`registerClient()` now throws `DynamicClientRegistrationUnsupportedError` when authorization server metadata omits `registration_endpoint`. The message explains how to use pre-registered client information or CIMD.
