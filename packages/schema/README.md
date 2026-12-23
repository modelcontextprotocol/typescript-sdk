# @modelcontextprotocol/schema

A fast JSON Schema 2020-12 validator with no dependencies, for Node, Bun and Cloudflare Workers.

> [!WARNING]
> Experimental. This package is not published, the SDK does not use it by default, and its engine and API are being rewritten.

```ts
import { compile } from '@modelcontextprotocol/schema';

const user = compile<{ name: string }>({
    type: 'object',
    properties: { name: { type: 'string' } },
    required: ['name']
});

user.check({ name: 'Ada' }); // true, and narrows the type
user.validate({ name: 1 });
// { valid: false, errors: [{ instancePath: "/name", keyword: "type", message: "..." }] }
```

## Cloudflare Workers

Workers allow `new Function` while an isolate starts and forbid it during requests. There are two engines, and `compile` picks the one that can run:

| Where `compile` is called                       | Engine        |                                                              |
| ----------------------------------------------- | ------------- | ------------------------------------------------------------ |
| Global scope                                    | `codegen`     | Evals once. The generated code lasts as long as the isolate. |
| During a request, or wherever eval is forbidden | `interpreter` | Never evals, and is quicker to set up.                       |

Eval at startup needs a compatibility date of 2025-06-01 or later, or the [`allow_eval_during_startup`](https://developers.cloudflare.com/workers/configuration/compatibility-flags/) flag. A module first imported during a request cannot eval. `validator.engine` says which engine you got.

Generating code is paid for at startup: for GitHub's 317 schemas it adds about 27 ms to a cold start, and makes repeated calls to one schema twice as fast, but does not help calls spread evenly over all of them. With many schemas or short-lived isolates, pass `engine: "interpreter"`.

## With the MCP SDK

```ts
import { SchemaValidator } from '@modelcontextprotocol/schema/mcp';
import { fromJsonSchema, McpServer } from '@modelcontextprotocol/server';

const validator = new SchemaValidator();
const inputSchema = fromJsonSchema({ type: 'object', required: ['title'] }, validator);

const server = new McpServer({ name: 'issues', version: '1.0.0' }, { jsonSchemaValidator: validator });
server.registerTool('create_issue', { inputSchema }, () => ({ content: [] }));
```

`Client` takes the same `jsonSchemaValidator` option. [examples/worker](examples/worker/index.ts) is a complete Worker.

In Workers, schemas seen in global scope become generated code. Elsewhere, a validator starts interpreted and becomes generated code after 1,000 calls.

Keep schemas in global scope if you can, and do not change one after use: validators are cached by object. If a handler has to rebuild its schemas, call `precompile([...schemas])` from the same entry point in global scope, and equal schemas will reuse that code. A `SchemaValidator` made with options has its own `precompile` method.

## Performance

<!-- bench:start -->

469 tool schemas (368 distinct) from 6 MCP servers, with generated payloads, on Node 24.21.0. Lower is better.

|                         |       Valid |     Invalid | Invalid, with errors |  Cold start |      Memory | Memory under load |     Gzipped |
| :---------------------- | ----------: | ----------: | -------------------: | ----------: | ----------: | ----------------: | ----------: |
| schema                  | **66.3 ns** | **49.6 ns** |               333 ns |     56.4 ms |     14.9 kB |           39.3 kB |     17.7 kB |
| Ajv                     |      153 ns |      144 ns |               273 ns |      498 ms |       41 kB |           82.7 kB |     42.3 kB |
| Ajv (`optimize: false`) |      156 ns |      136 ns |           **270 ns** |      352 ms |     45.7 kB |           87.4 kB |     42.3 kB |
| ata                     |      125 ns |     90.8 ns |               334 ns |     70.7 ms |     17.4 kB |            187 kB |      164 kB |
| TypeBox                 |      202 ns |      127 ns |              12.4 µs |     88.8 ms |     26.4 kB |           33.7 kB |     17.3 kB |
| schema (no eval)        |      118 ns |     84.7 ns |               325 ns | **16.2 ms** |     4.09 kB |            5.7 kB |     17.7 kB |
| pi-schema (no eval)     |      131 ns |     96.6 ns |              2.17 µs |     24.4 ms |     4.61 kB |           11.3 kB |     15.8 kB |
| ata (no eval)           |      289 ns |      203 ns |              1.19 µs |     47.8 ms |     17.4 kB |           46.1 kB |     63.3 kB |
| cfworker (no eval)      |     6.76 µs |     5.33 µs |              6.85 µs |     29.2 ms |     4.91 kB |           5.67 kB | **6.45 kB** |
| TypeBox (no eval)       |     9.98 µs |     5.16 µs |                17 µs |       37 ms | **2.05 kB** |          **3 kB** |     12.2 kB |

The first three columns are per payload, as the geometric mean over the servers. Cold start is importing the library, then compiling and calling the 317 schemas of GitHub. Memory is per schema, after valid data only and then after sustained mixed traffic.

This package was tuned on this corpus, and it reports fewer errors than Ajv for a failed union. [BENCHMARKS.md](BENCHMARKS.md) has the method, each server, and the results in workerd.

These results were recorded before the package moved to tsdown and the benchmark to esbuild.

<!-- bench:end -->

## Options

| Option      | Default                                                    |                                                                                                                 |
| ----------- | ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `engine`    | `"auto"`                                                   | `"codegen"` throws where eval is forbidden. `"interpreter"` never evals.                                        |
| `formats`   | None for `compile`, all for `SchemaValidator`              | Checks for `format`. `@modelcontextprotocol/schema/formats` has the 19 that the spec defines.                   |
| `schemas`   | None for `compile`, the meta-schemas for `SchemaValidator` | Documents that `$ref` may name, by URI, such as `@modelcontextprotocol/schema/metaschemas`. Nothing is fetched. |
| `dialect`   | `"2020-12"`                                                | For schemas without `$schema`. Also `"2019-09"`, `"draft-07"` and `"draft-06"`.                                 |
| `maxErrors` | 50                                                         | How many errors `validate` reports.                                                                             |

`compile` throws a `SchemaError` for a malformed keyword, an unresolved `$ref`, an unknown `$schema` or a schema that is too complex.

## Conformance

Both engines get the same results on the [official test suite](test/suite/README.md).

| Dialect  |    Required |   Formats | Other optional |
| -------- | ----------: | --------: | -------------: |
| 2020-12  | 1402 / 1402 | 815 / 815 |      200 / 211 |
| 2019-09  | 1372 / 1372 | 803 / 803 |      181 / 192 |
| draft-07 | 1036 / 1036 | 735 / 735 |      142 / 157 |
| draft-06 |   942 / 942 | 358 / 358 |      106 / 117 |

The [optional misses](test/suite/known-failures.ts) are numbers that `JSON.parse` rounds, and draft-07's content assertions.

## Limits

- **A hostile schema can still exhaust CPU or memory**, through an expensive `pattern` or recursion that doubles at each level of the data. Code injection, `$ref` loops and oversized schemas are guarded against, and a `pattern` may have at most 4,096 characters and 32 nested groups, with fewer than 250 `\p` escapes in a schema.
- **Data must be shaped like JSON**: plain objects with their own enumerable properties. `undefined` properties are absent, `NaN` and `Infinity` are not numbers, and `toJSON` is not called. Data too deep for the stack is invalid.

## Differences from the SDK's Ajv provider

Check these before switching an existing client or server.

- Formats follow their RFCs. A `date-time` with a space or a `+0000` offset, the `duration` `PT1H30S` and a `uuid` starting `urn:uuid:` all pass Ajv and fail here. Ajv's own formats, such as `url`, `byte` and `int32`, are not checked.
- OpenAPI's `nullable: true` is ignored, so `null` is rejected.
- Keywords that a dialect ignores are ignored: the siblings of `$ref` in draft-07, and `if` in draft-06.
- Some schemas that Ajv compiles throw: malformed keywords such as `maxLength: -1`, anchors in another dialect's syntax, and OpenAPI-style `oneOf`/`allOf` inheritance cycles.
- A `$ref` cannot reach the `$id` of a schema compiled earlier. Pass it in `schemas`.
- A failed union reports its likeliest branch rather than every branch.

## Development

```sh
pnpm build        # tsdown
pnpm check        # types, ESLint and Prettier
pnpm test         # Vitest, including the official suite and workerd
pnpm conformance  # the table above
pnpm fuzz         # both engines against a reference validator
pnpm bench        # rewrites BENCHMARKS.md and the table above
```

[bench/README.md](bench/README.md) covers the profilers. The benchmark and profiler scripts need Node 24.
