---
'@modelcontextprotocol/core-internal': minor
'@modelcontextprotocol/client': minor
'@modelcontextprotocol/server': minor
---

With the new `openTelemetry: true` option, `Client`, `Server` and `McpServer` emit OpenTelemetry spans and `mcp.client.operation.duration` / `mcp.server.operation.duration` histograms for every MCP request and notification except `notifications/message`, following the OpenTelemetry semantic conventions for MCP, and propagate W3C trace context through `params._meta` (SEP-414). It is off by default, so upgrading changes no traces and no messages. To turn it on, register an OpenTelemetry SDK and pass the option to each `Client`, `Server` or `McpServer`. Without an OpenTelemetry SDK, the option records nothing and leaves messages unchanged.

`@opentelemetry/api` (`~1.9.0`) is a new dependency of `@modelcontextprotocol/client` and `@modelcontextprotocol/server`; every package manager installs it. If the application registers its OpenTelemetry SDK through `@opentelemetry/api` 1.9 or later, MCP spans and metrics reach it once the option is on, even when a second copy is installed. An application on an older version keeps working, but gets no MCP telemetry.

What to know before you turn it on:

- MCP spans and metrics appear under the `@modelcontextprotocol/client` and `@modelcontextprotocol/server` instrumentation scopes. If you already trace MCP, leave the option off, or with Sentry remove its `McpServer` integration, to avoid duplicate spans. Filtering the MCP scopes instead leaves handler spans parented on spans that are never exported.
- Outgoing requests and notifications carry whatever your global propagator writes, in `params._meta`, as HTTP requests carry it in headers: `traceparent` and `tracestate`, plus `baggage` if the propagator includes W3C Baggage (the `NodeSDK` default), so baggage entries reach MCP peers, including third-party servers. Register `W3CTraceContextPropagator` alone to send trace context only.
- Servers that validate a custom method's params with a strict schema need an optional `_meta` member, as they already do for callers that pass `onprogress`.

Spans do not record tool arguments, tool results or prompt arguments. They do record JSON-RPC error messages, handler exception messages and resource URIs. The span and attribute names are experimental while the MCP semantic conventions are in development.
