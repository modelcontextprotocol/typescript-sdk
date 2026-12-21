---
'@modelcontextprotocol/server': minor
---

`EventsExtension` takes pluggable `storage`, so one event type serves poll, push and webhook from any instance, including on serverless hosts. Implement `EventsStorage` on your database, optionally pass `schedule` to put webhook jobs on your queue, and run them with `deliver()`. Nothing changes without `storage`.
