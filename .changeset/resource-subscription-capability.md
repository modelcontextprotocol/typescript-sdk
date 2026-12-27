---
'@modelcontextprotocol/server': patch
---

`Server.sendResourceUpdated()` and calls to register `resources/subscribe` or `resources/unsubscribe` handlers now throw an `SdkError` with code `CapabilityNotSupported` unless the server advertises `capabilities.resources.subscribe: true`. Resource list change notifications still work without this flag.
