# @modelcontextprotocol/schema

A JSON Schema validator with [Ajv](https://ajv.js.org) 8's API and error objects. It has no dependencies and works with or without `eval`, so it also runs in Cloudflare Workers. It supports JSON Schema 2020-12, 2019-09, draft-07 and draft-06.

The package is private for now. The client and server packages bundle its `SchemaValidator` as an opt-in at `validators/schema`, and do not use it by default. Minified and gzipped, the SDK entry is about 37 kB, and an Ajv class with the formats about 45 kB. [DESIGN.md](DESIGN.md) explains how it works.

## With the MCP SDK

```ts
import { Client } from '@modelcontextprotocol/client';
import { SchemaValidator } from '@modelcontextprotocol/client/validators/schema';

const client = new Client({ name: 'client', version: '1.0.0' }, { jsonSchemaValidator: new SchemaValidator() });
```

`@modelcontextprotocol/server/validators/schema` and `@modelcontextprotocol/schema/mcp` export it too. Servers take the same option, and `fromJsonSchema` takes the validator as its second argument. Verdicts and messages match the SDK's default Ajv provider, apart from the [differences from Ajv](#differences-from-ajv), the [limits on work and memory](#untrusted-schemas-and-data) and these:

- A message adds the offending property name or the allowed values, as in `data must NOT have additional properties ("colour")`. It is cut short after about 10,000 characters.
- Two schemas with the same `$id` are each validated as written.
- Only the [first and the latest](#memory) schemas with an `$id` stay available to `$ref`. Other schemas are freed when you drop them.

### Coming from the Workers default

In Workers and browsers the SDK uses `@cfworker/json-schema`, which is more forgiving than Ajv and this package. Try your schemas before you switch: a Worker that compiles one of these in global scope fails to start, because `getValidator` throws.

- `nullable` without `type`, as beside `anyOf` or `$ref`.
- The older `id`, `required: true` and `exclusiveMinimum: true`.
- An array in `items`, unless `$schema` names an older dialect.
- A value of the wrong kind, such as `properties: []`, `properties: null`, `format: null`, `minLength: '1'` or `type: 'any'`.
- A dangling `$ref`, or a `pattern` that is not valid with the `u` flag, even on a property that callers leave out.

Some verdicts change too. The `time` format needs a time zone, `email` rejects `a@localhost`, `int32` and `byte` are checked, `nullable: true` admits `null`, and both `$dynamicRef` and keywords beside a draft-07 `$ref` apply.

## In place of Ajv

Change the import, in ESM or CommonJS:

| Before          | After                                    |
| --------------- | ---------------------------------------- |
| `ajv`           | `@modelcontextprotocol/schema`           |
| `ajv/dist/2020` | `@modelcontextprotocol/schema/dist/2020` |
| `ajv/dist/2019` | `@modelcontextprotocol/schema/dist/2019` |
| `ajv-formats`   | `@modelcontextprotocol/schema/formats`   |

```ts
import Ajv2020 from '@modelcontextprotocol/schema/dist/2020';
import addFormats from '@modelcontextprotocol/schema/formats';

const ajv = addFormats(new Ajv2020({ allErrors: true }));
const validate = ajv.compile({ type: 'object', properties: { to: { type: 'string', format: 'email' } } });

if (!validate({ to: 'nobody' })) console.log(ajv.errorsText(validate.errors)); // data/to must match format "email"
```

The formats match version 3 of `ajv-formats`. Version 2, which RJSF and JSON Forms use, also accepts a `time` or `date-time` without a time zone, so keep that plugin if you rely on it. The real `ajv-formats` accepts an instance from this package, but needs a cast in TypeScript while Ajv's own types are installed.

Replacing `ajv` everywhere with an npm alias or override works only for some packages. `ajv-formats`, `ajv-keywords`, `conf` and Fastify load. These do not work, whichever way you swap:

- webpack's `schema-utils`, Spectral and `ajv-errors`, which define keywords with `code`.
- RJSF's precompiled validators, and the standalone modes of Fastify and `fast-json-stringify`.
- `ajv-draft-04`, and anything else that imports a file that this package lacks, such as `dist/core`, `dist/compile/names`, `dist/compile/ref_error`, `dist/runtime/uri` or `dist/runtime/ucs2length`. The `formats` entry has no `fullFormats`.

## Cloudflare Workers and `eval`

Generated code only makes busy schemas faster. Workers allow it in global scope, from compatibility date 2025-06-01, so compile the schemas you know there, as the [example Worker](example/worker.ts) does. A schema that arrives in a request is validated without it.

The Ajv classes and `SchemaValidator` take one extra option, `eval`. Where the runtime refuses to generate code, the package stops asking.

| `eval`                         | Generates code          | Uses it                 |
| ------------------------------ | ----------------------- | ----------------------- |
| `'hot'` (default)              | once the schema is busy | at once                 |
| `'eager'` (default in Workers) | in `compile()`          | once the schema is busy |
| `'always'`                     | in `compile()`          | at once                 |
| `false`                        | never                   |                         |

A schema that got its code by being busy can give it up again after a long idle spell. To keep startup short, `'eager'` stops after the first 140 or so subschemas in an isolate, so compile the busiest schemas first.

## Memory

Compiling fresh schema objects for every request does not make memory grow. A validator is freed with its schema, unless the schema has an `$id`:

- `SchemaValidator` keeps the first 256 and the latest 256 of those, up to about 500 kB of JSON for each group.
- This package's `Ajv` classes keep all of them, at a few kB each, until you call `removeSchema`. Set `addUsedSchema: false` to keep none.

Equal schemas can share their compiled form through a table of bounded size. If a schema's compiled form is very large, or large for its text, `SchemaValidator` may keep only the text and compile it again when it is used. Those compiled forms, and the ones that calls have added much to, are in a cache that can outlast their validators. It takes up to about 35 MB in Node 24, multiplied by `allowance`, and instances with the same `allowance` share one.

## Performance

<!-- bench:start -->

469 tool schemas (368 distinct) from 6 MCP servers, with generated payloads, on Node 24.21.0. Lower is better.

|                     |      Valid | 20% invalid | Invalid, all errors | Cold start |      Memory | Memory under load |     Gzipped |
| :------------------ | ---------: | ----------: | ------------------: | ---------: | ----------: | ----------------: | ----------: |
| schema              | **104 ns** |  **183 ns** |          **296 ns** |    26.3 ms |     5.93 kB |           9.42 kB |     45.4 kB |
| Ajv                 |     170 ns |      248 ns |              299 ns |     505 ms |       41 kB |           82.7 kB |       45 kB |
| ata                 |     147 ns |      290 ns |              426 ns |    81.3 ms |     17.5 kB |            188 kB |      175 kB |
| TypeBox             |     229 ns |     2.97 µs |             12.3 µs |    96.9 ms |     27.9 kB |             34 kB |     19.1 kB |
| schema (no eval)    |     139 ns |      208 ns |              326 ns |  **22 ms** |     5.81 kB |           8.72 kB |     45.4 kB |
| pi-schema (no eval) |     142 ns |      603 ns |             2.09 µs |    24.5 ms |     4.64 kB |           11.4 kB |     16.2 kB |
| ata (no eval)       |     297 ns |      564 ns |             1.25 µs |      55 ms |     17.7 kB |           46.4 kB |     68.1 kB |
| cfworker (no eval)  |    6.64 µs |     6.75 µs |             6.78 µs |      29 ms |     5.06 kB |           5.67 kB | **6.58 kB** |
| TypeBox (no eval)   |    10.4 µs |     11.9 µs |             17.3 µs |    41.9 ms | **2.22 kB** |        **3.2 kB** |     14.2 kB |

The first three columns are per payload, as the geometric mean over the servers. Cold start is importing the library, then compiling and calling the 317 schemas of GitHub. Memory is per schema, after valid data only and then after sustained mixed traffic.

This package was tuned on this corpus. [BENCHMARKS.md](BENCHMARKS.md) has the method, each server, and the results in Bun and workerd.

<!-- bench:end -->

## Differences from Ajv

These throw:

- Ajv's code generator: `_`, `str`, `KeywordCxt` and the like, and the `code.source` and `code.process` options.
- Compiling a schema that uses a keyword with `code` or a generated error. That rules out `ajv-errors`, and `typeof`, `regexp`, `transform`, `patternRequired`, `deepRequired` and `select` from `ajv-keywords`. Keywords with `validate`, `compile` or `macro` work, and so does `fjs_type`, which Fastify's serializer adds.
- Compiling a schema that uses an asynchronous keyword or format. Other `$async` schemas work.
- JSON Type Definition, standalone code, draft-04 (`schemaId: 'id'`), and imports of most of Ajv's other files.
- The `next` and `unevaluated` options in the draft-07 class. Use `Ajv2019` or `Ajv2020`.
- A broken reference or malformed keyword in a subschema that Ajv skips because it has no effect, such as an `if` without `then` or `else`.
- Validating with `coerceTypes: 'array'` when `unevaluatedItems` refers back to its own schema can wrap a value without end, which is a `RangeError`.

These follow the specification, and verdicts and errors can differ from Ajv's:

- `unevaluatedItems` and `unevaluatedProperties` beside `contains`, `if`, `anyOf`, `oneOf`, `dependentSchemas`, `discriminator` or a recursive `$ref`.
- `$dynamicRef` and `$recursiveRef`.
- `multipleOf` divides in decimal, so 0.3 is a multiple of 0.1, and 1 is not a multiple of `1 / 3`.
- `toString`, `constructor`, `__proto__` and `""` are ordinary property names.
- `__proto__` is kept in a `default`.
- `const`, `enum` and `uniqueItems` compare objects without a prototype like any others.
- `contains` and `uniqueItems` apply to every array, including an empty one or one shorter than its tuple.
- The `$vocabulary` of a custom meta-schema counts in the classes.
- An empty `enum` compiles, strict mode knows `$anchor`, and a schema can refer to its own root with `addUsedSchema: false`.
- An `$id` or `$anchor` inside an unknown keyword gives way to one of the same name in a subschema.
- Two schemas cannot share a name. That includes a root `$id` such as `#a` that a subschema repeats, or `https://example.com` beside `https://example.com/`.

These differ without throwing:

- `uriResolver.resolve` is asked where each reference points, but not about `$id`s, and `parse` and `serialize` are never called.
- Options that only tune generated code or JSON Type Definition have no effect, and neither has `dynamicRef`.
- A non-enumerable property of a plain object can be ignored unless it is required. Getters on class instances are seen.
- The meta-schemas, including those in `dist/refs` and `lib/refs`, have no annotations, defaults or formats, so a `$ref` to one checks no formats and fills in no defaults.
- Other schemas cannot refer to an `$id` inside a schema that has neither an `$id` nor a key itself, or to a schema that failed its meta-schema.
- If `addSchema` is given a key such as `#/definitions/A` and a schema has that pointer itself, its `$ref` goes to its own definition. Ajv uses the added one.
- Strict mode reports each finding once. Their order and exact location can differ, and so can `strictRequired` when neighbouring subschemas define the property.
- Without `allErrors`, a schema that has both `if` and `patternProperties` can report more errors. An error under `propertyNames` can have a `propertyName` that Ajv leaves out.
- The context that a keyword's `compile` or `macro` receives has only `self`, `opts`, `schema`, `baseId`, `errSchemaPath` and `compositeRule`, which does not see past a `$ref`.
- `getSchema` with a pointer to a bare `$ref` gives the same verdicts, but its `schema` and `schemaPath`s start at that `$ref`.
- `removeSchema` also drops the pointers that `getSchema` has compiled.
- Coercion inside `propertyNames` never writes to the data.
- A default that `removeAdditional` deletes again in a `dependencies` subschema counts as absent.
- `ajv.RULES`, `ajv.scope` and `validate.evaluated` do not exist, `getKeyword` returns `true` for a built-in keyword, and `addFormats.get` can return a function where `ajv-formats` returns a `RegExp`.
- `JSONSchemaType` accepts some schemas that Ajv's type rejects. In TypeScript, a plugin that is typed against Ajv's own class, such as the real `ajv-formats`, needs a cast.

As in Ajv, and unlike the specifications, keywords beside a `$ref` apply in draft-07 and draft-06, and the class decides the dialect of a referenced document.

## Untrusted schemas and data

Use `SchemaValidator` for schemas or data from a peer that you do not trust. It limits its work and memory. At a limit, `getValidator` throws an `Error`, or the validator returns an invalid result, even under `not` or `if`. A validator never throws and never returns a promise.

If your own schemas or data reach a limit, the message names the `allowance` option. `new SchemaValidator({ allowance: 4 })` multiplies the limits below by four, apart from those on names, anchors, errors and the stack. That also lets a peer cause four times the work.

Schemas:

- Nothing in a schema becomes code, other than as a quoted string or a number.
- A schema can have about 2 MB of JSON, 256 levels of nesting, and 8 MB of compiled form, including what it refers to. That is about 1,000 OpenAPI models of 15 properties, 8,000 small definitions, or a `oneOf` of 38,000 constants.
- Schemas that refer to other schemas share a further limit, which is restored whenever the caller yields: their references can reach at most about 24 MB of JSON in all, not counting descriptions, and a part counts once for each schema that reaches it.
- A key in a schema, or a required name, can have 16,382 characters.
- A `pattern` can have 32,768 characters, 500 levels of groups and 1,000 named groups, and an anchor 1,024 characters.
- A name in `required`, `dependentRequired` or `dependencies` cannot be an array, an object or a number that is not a safe integer.
- A `$ref` to another schema goes to the first one that claimed the `$id`. An `$id` that has been forgotten can be claimed again, so compile trusted schemas first, or give untrusted ones their own instance.

Data:

- A call gets 5 million steps, and more for each value or 4 characters of its input: 256 each up to 32 million, or 16 each if that comes to more. Data that needs more is invalid even if it matches the schema, with a message that starts `data could not be validated`. Near the limit, that can depend on how much the validator has been used.
- That is enough for 5 MB of data under a tagged union of 200 variants, a choice of 200 constants, an `enum` of 5,000 values or `uniqueItems`. A tag is a `const` or an `enum` of up to 32 values, though strings of over 100 characters may not count, nor may an `enum` of over 4 in a schema with tens of thousands of branches. A union without one costs steps for every branch, at every level if it is recursive, and so does a list of `if`s: with 100 `if`s for each 60-byte item, 1 MB passes and 5 MB does not.
- An object with integer keys takes more steps, most of all if they run from below 1,024 to a few thousand with gaps: a list of small ones such as `{ "412": 1, "873": 2 }` can run out at about 1 to 3 MB. Data with more than 8 property names of over 16,383 characters gets only the first 5 million.
- Data that is too deep for the stack is invalid too. With Node 24's default, a recursive object can nest about 3,000 levels, and a recursive `anyOf` about 500.
- `pattern` and `patternProperties` run in the package's own matcher. Most patterns take linear time even if they can match in very many ways, such as `^(a+)+$`. Lookarounds, backreferences and counted groups can use up the steps.
- Most common patterns accept 5 MB of input. One that repeats a group can fill the matcher's stack: Zod's `base64` pattern at about 8 MB, and `^(.|\s)*\S(.|\s)*$` at 2 MB. A list of Zod's `ipv6` strings can run out of steps at about 2.7 MB.
- A `regex`, or a `uri-template` that is not a simple one, is invalid if it has more than 16,384 characters.
- After about 1,000 errors in one call, or fewer with very deep data, further errors are left out, and a union may list only those of the one branch that the value's type or tag selects. The verdict is not affected.

Time and memory still grow with what a peer sends, so limit the size and number of its messages. The following are the worst cases found so far in Node 24, not bounds. A list of tools of under 1 MB can take about 7 seconds to compile, and one of 4 MB can keep about 80 MB. Calling every tool in such a list adds up to about 25 MB, apart from generated code that V8 caches until it needs the room. A call with 4 MB of data can take about 5 seconds, or exhaust a 192 MB heap though not a 256 MB one, and even a small call can take about a tenth of a second. These figures do not hold with `eval: 'always'`, which generates code for every schema.

### With the classes

This package's `Ajv` classes have fewer limits, and throw a `RangeError` for data that reaches one, or that is too deep for the stack.

- They have no limit on the steps of a call, and run patterns with `RegExp`. Pass `code: { regExp: safeRegExp }` to give them the package's matcher.
- `compile()` throws for a schema whose references expand it to several times the size of the documents involved.
- References that would take exponential time are cut short by remembering verdicts, and a repeated failure is summarised as one `$ref` error. In a call that goes through more than 20,000 combinations, that can happen to a schema without references too. Options that change data, `verbose`, `$data`, custom keywords and `formatMinimum` with its siblings cannot remember verdicts, so they throw instead, which with large data can take many seconds.
- Errors stop at about 100,000 in one call, or fewer with very deep data.
- Do not use options that change data with untrusted schemas. `useDefaults` lets a schema grow the data without limit, and data can nest only about 1,700 levels with it.

## Development

`pnpm check`, `pnpm build` and `pnpm test` work as in the other packages. The tests run the required cases of the official JSON Schema test suite through the Ajv classes, compare against Ajv, and start real Workers in workerd.
