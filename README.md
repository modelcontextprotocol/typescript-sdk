# Schema probe

A Worker that compares the MCP TypeScript SDK's opt-in `SchemaValidator` with its `@cfworker/json-schema` provider, on the tool schemas of the GitHub and Playwright MCP servers with generated payloads.

Run `npx wrangler deploy`, open the URL and press Run. Anyone with the URL can spend its CPU time, so run `npx wrangler delete` afterwards.

A deployed Worker's clock stands still while it computes, so the page times whole requests and subtracts an empty one. The free plan's CPU limit leaves little to measure above network noise. Both validators share one isolate, so startup time and memory are not compared.

`vendor/sdk.js` is `@modelcontextprotocol/server` built at commit d7e6313 of modelcontextprotocol/typescript-sdk, and `vendor/corpus.js` is from its benchmark. Their licences are in `licenses`.
