---
'@modelcontextprotocol/server': minor
---

`EventsExtension` takes pluggable `storage`, so one event type serves poll, push and webhook from any instance, including on serverless hosts. Implement `EventsStorage` on your database. `flush()` sends pending webhooks: call it at startup on a long-lived server, or after `emit()` and from cron on a serverless host. Set `autoFlush: false` on a Node.js host that freezes between requests. Nothing changes without `storage`.
