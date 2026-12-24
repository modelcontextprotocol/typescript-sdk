---
'@modelcontextprotocol/server': minor
---

Events: a `check` event type can feed its webhook subscriptions from `emit()`, so one type serves poll and webhook on hosts that keep no process alive between requests. Register it with `webhookDelivery: 'emit'` (new `CheckEmitEventDefinition`): the handle then has `emit()`, which sends the event to the type's webhook subscriptions through `webhookStore` from any instance, and the SDK runs no `check` loop and calls `check` for no webhook subscription of the type. Poll and push keep reading `check`. Emit each event under the `eventId` that `check` returns it with; an emit without one is dropped and reported to `onerror`. `match` and `transform` are accepted on such a type and apply to its emitted events. Its webhook subscriptions have no position: subscribe, refresh and every event body carry `cursor: null`. Without the option nothing changes.
