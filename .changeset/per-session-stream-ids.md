---
'@modelcontextprotocol/server': patch
---

The stream IDs that the Streamable HTTP server transport passes to an `EventStore` are now unique per session: a session's GET stream is stored under a UUID instead of `_GET_stream`. `replayEventsAfter` must replay only the stream of the given event, and both it and `getStreamIdForEventId` must return that stream's ID exactly as `storeEvent` received it. Resuming can fail with a 400 if a store returns anything else, such as an event ID, or if the stream was stored before this release. Without `crypto.subtle`, a session resumes its streams only on the transport that stored them. Transports without sessions keep their stream IDs. A store copied from the earlier `InMemoryEventStore` example can repeat notifications when a GET stream resumes; replay events in the order they were stored instead of sorting their IDs.
