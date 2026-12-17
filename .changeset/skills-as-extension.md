---
'@modelcontextprotocol/server': minor
---

`SkillsExtension` is now a server extension: serve it with `new McpServer(info, { extensions: [skills] })`. This wiring is experimental: it may change in a minor release while the extensions SEPs settle. The rest of the Skills API is unchanged. `SkillsExtension.attach(server)` still works and is deprecated; it will be removed in a later minor release. Passing two skills extensions to one server in `extensions` fails construction (a duplicate extension id).

When you move from `attach`, check for a `ResourceTemplate` of your own that overlaps the skills' URIs (`skill://`, or your `baseUri`). With `extensions`, the skills template is registered first (unless an async extension delays it), so your template's read callback and `scopeChallenge` do not run for those URIs. To keep yours first, [wrap the extension](https://ts.sdk.modelcontextprotocol.io/v2/advanced/extensions#wrap-an-extension) and register it before `skills.setup(ctx)`. A fixed-URI resource still wins at its URI.
