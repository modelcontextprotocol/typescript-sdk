# Benchmark corpus

Real schemas from MCP servers, unmodified, with payloads to validate against them.

| Suite             | Source                                                                                                           | How the schemas were read                                                    | Licence                                         |
| ----------------- | ---------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | ----------------------------------------------- |
| `github`          | [github/github-mcp-server](https://github.com/github/github-mcp-server)                                          | The repository's tool snapshots, which cover optional toolsets too           | [MIT](licenses/github.txt)                      |
| `playwright`      | [@playwright/mcp](https://www.npmjs.com/package/@playwright/mcp)                                                 | `tools/list`                                                                 | [Apache-2.0](licenses/playwright.txt)           |
| `chrome-devtools` | [chrome-devtools-mcp](https://www.npmjs.com/package/chrome-devtools-mcp)                                         | `tools/list`                                                                 | [Apache-2.0](licenses/chrome-devtools.txt)      |
| `xcodebuild`      | [xcodebuildmcp](https://www.npmjs.com/package/xcodebuildmcp)                                                     | `tools/list`                                                                 | [MIT](licenses/xcodebuild.txt)                  |
| `filesystem`      | [@modelcontextprotocol/server-filesystem](https://www.npmjs.com/package/@modelcontextprotocol/server-filesystem) | `tools/list`                                                                 | [Apache-2.0 and MIT](licenses/mcp-protocol.txt) |
| `memory`          | [@modelcontextprotocol/server-memory](https://www.npmjs.com/package/@modelcontextprotocol/server-memory)         | `tools/list`                                                                 | [Apache-2.0 and MIT](licenses/mcp-protocol.txt) |
| `mcp-protocol`    | [The MCP specification](https://github.com/modelcontextprotocol/modelcontextprotocol)                            | Each type in `schema.json` that has an example, with the definitions it uses | [Apache-2.0 and MIT](licenses/mcp-protocol.txt) |

Each file in `data/` records the version or commit it came from. Input and output schemas are both included, one case per tool, so a schema that several tools share appears several times.

## The payloads are generated

They are not captured traffic. Only the valid `mcp-protocol` payloads are real: they are the specification's examples.

- Valid payloads come from a seeded generator, [payloads.ts](payloads.ts). They vary in which optional properties they have, in key order and in union branch, so that a validator cannot specialise on one object shape. Strings are sized by property name, and lists have up to 10 items.
- Each invalid payload is a valid one with one mistake: a wrong type, a missing or unknown property, a wrong enum value or a number out of range.
- Ajv and @cfworker/json-schema must agree on every verdict, and no verdict depends on whether `format` is checked. This package plays no part in generating them.

These schemas hardly use `pattern`, and never use `uniqueItems`, `unevaluated*` or `$dynamicRef`, so the corpus says nothing about the speed of those keywords.

## Refreshing

```sh
pnpm corpus              # fetch the latest version of every source
pnpm corpus github       # fetch one
pnpm corpus --offline    # keep the schemas and regenerate the payloads
```

Fetching an npm source installs that server in a temporary directory and runs it on your machine. To add a server, add an entry to [sources.ts](sources.ts).
