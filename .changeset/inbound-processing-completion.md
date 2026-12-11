---
'@modelcontextprotocol/server': minor
'@modelcontextprotocol/client': minor
---

Add local inbound-processing completion metadata for transport adapters. Completion follows request handlers, response transmission and internal request cleanup; cancellation alone does not complete a request. The stdio entry preserves this metadata through opening and error paths and holds listen requests until subscription teardown. Export a stdio capability marker so reusable bounded admission can reject SDK versions without this contract. Completion remains independent of OpenTelemetry span outcomes and permits request-ID reuse from the callback after controller cleanup.

Queue subscription acknowledgements before routed changes and retain pending writes without blocking unrelated cancellation. Client completion also waits for asynchronous cache invalidation while notification handlers dispatch immediately.

Keep related-request aborts and timeouts prompt while retaining ownership of their started request and cancellation writes through completion. Retain every automatically fulfilled input-required round through local handler settlement, including aborted sibling handlers. A disconnect during graceful stdio shutdown aborts active handlers immediately while subscription completion still waits for its pending writes.
