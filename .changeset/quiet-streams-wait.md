---
'@modelcontextprotocol/client': patch
---

Bound the `connect()` wait for the auto-opened `subscriptions/listen` acknowledgement.

When `ClientOptions.listChanged` handlers are configured and the connection negotiates
the 2026-07-28 era, `connect()` opens a subscription and awaits its acknowledgement
using the caller's connect timeout. A server that completes `initialize` and
`tools/list` but never answers `subscriptions/listen` therefore blocked `connect()`
for the entire connect timeout — with a 20s `connectionTimeoutMs` this surfaced as
"did not complete initialize within 20s", even though the connection was already
usable.

The acknowledgement wait is now capped at 1.5s. A slower ack is a soft failure
(reported via `onerror`, connect resolves without a live subscription, and the
consumer can call `listen()` later), so an optional stream can no longer delay or
fail connection setup. Servers that acknowledge promptly are unaffected.

Reproduction: a stdio server that answers `server/discover`, `initialize` and
`tools/list` but never answers `subscriptions/listen` made `connect()` take 20,056ms
before the change and 54ms after it, with `listChanged: { tools: { onChanged } }` and
`versionNegotiation: { mode: 'auto' }`.
