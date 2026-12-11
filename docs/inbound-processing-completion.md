# Local inbound-processing completion

Transport adapters may attach `MessageExtraInfo.onMessageProcessed` when forwarding an inbound message to a connected protocol instance or the `serveStdio` entry. The callback runs once after SDK-owned processing, including asynchronous handlers, response `send()` settlement and request-controller cleanup. Failed handlers, failed writes and entry-level rejection paths also complete after their owned work.

For writes owned by an observed message, `StdioServerTransport` waits for the individual Node Writable chunk callback, including failed callbacks. Ordinary sends retain their usual stream acceptance and backpressure behavior. Backpressure or stream error events alone do not complete that write.

Other transports complete writes according to their `send()` promise. Wrappers around `StdioServerTransport` must forward `TransportSendOptions` and await the underlying `send()` to preserve its write-callback guarantee. A cancellation notification or transport close does not settle an unfinished handler or write.

A related `ctx.mcpReq.send()` call rejects promptly on abort or timeout. The inbound message retains any already-started request and cancellation writes until they settle, so handling that error does not release its completion early.

Completion follows the existing [stdio shutdown behavior](./serving/stdio.md#shut-down-cleanly): stdin EOF aborts in-flight requests and suppresses their responses. A handler that continues running after abort retains its completion until it settles.

For `subscriptions/listen`, the opening acknowledgement is queued before routed change notifications and is not completion. The stdio entry waits for cancellation or teardown, including a pending acknowledgement and any graceful terminal write it owns. A failed acknowledgement retires that subscription and releases its slot. Completion waits for any writes already started for it. Pending subscription writes retain admission without blocking unrelated inbound cancellation. `supportsInboundMessageCompletion` is exported from `@modelcontextprotocol/server/stdio` for adapters that require this contract before accepting input.

Keep responses, cancellation notifications and other control traffic flowing when request admission slots are full. A long-lived listen holds its slot until cancellation or teardown, so queuing its cancellation behind the same limit can prevent it from completing.

Each response has its own completion. Every automatically fulfilled `input_required` round retains its credit while its local input handlers run; handing off the retry allows the transport to admit its reply using the same credit. The public request promise still waits for the final result. If one input handler fails, the request rejects promptly, but that message's completion still waits for any aborted sibling handlers to settle.

Client change notifications include asynchronous cache eviction in completion. Notification handlers start immediately while the cache store is pending; completion waits for both the handler and eviction from all affected cache partitions. Built-in `listChanged` auto-refresh runs separately: completion does not wait for its scheduled refresh, including any debounce delay or the later `onChanged` callback.

The metadata is local and is never serialized. It is suitable for returning a local admission credit or reusing an inbound request identifier. It does not prove delivery to the remote peer, remote effects, resource cleanup started outside the handler's returned promise, or application-owned physical settlement. Applications must join their own work before their handlers finish. Observers should not throw; observer errors are reported through the existing error callback.

Completion is independent of OpenTelemetry span outcomes: a span may end before a response write settles or when cancellation starts, while the message remains admitted until its owned work finishes. Completion is not FIFO across messages. An adapter may synchronously reuse a completed request ID from its callback; the previous request controller has already been removed.
