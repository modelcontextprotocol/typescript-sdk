---
'@modelcontextprotocol/server': patch
---

Load the built-in OpenTelemetry instrumentation only when it is enabled so default server bundles omit `@opentelemetry/api`.
