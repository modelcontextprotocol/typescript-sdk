# @modelcontextprotocol/schema

A JSON Schema validator with [Ajv](https://ajv.js.org) 8's API and error objects. It has no dependencies and works with or without `eval`, so it also runs in Cloudflare Workers. It supports JSON Schema 2020-12, 2019-09, draft-07 and draft-06.

The package is private for now. The client and server packages bundle its `SchemaValidator` as an opt-in at `validators/schema`, and do not use it by default. [DESIGN.md](DESIGN.md) explains how it works.

## With the MCP SDK

```ts
import { Client } from '@modelcontextprotocol/client';
import { SchemaValidator } from '@modelcontextprotocol/client/validators/schema';

const client = new Client({ name: 'client', version: '1.0.0' }, { jsonSchemaValidator: new SchemaValidator() });
```

`@modelcontextprotocol/server/validators/schema` and `@modelcontextprotocol/schema/mcp` export it too. Servers take the same option, and `fromJsonSchema` takes the validator as its second argument. Verdicts and messages match the SDK's default Ajv provider, apart from the [differences from Ajv](#differences-from-ajv) and these:

- Two schemas with the same `$id` are each validated as written. The Ajv provider reuses the first.
- Only the last 256 schemas with an `$id` stay available to `$ref`. Other schemas are freed when you drop them.
- A `$async` schema is validated like any other. The Ajv provider accepts every value for one.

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

## Cloudflare Workers and `eval`

Generated code only makes busy schemas faster. Workers allow it in global scope, from compatibility date 2025-06-01, so compile the schemas you know there, as the [example Worker](example/worker.ts) does. A schema that arrives in a request is validated without it.

The Ajv classes and `SchemaValidator` take one extra option, `eval`. Where the runtime refuses to generate code, the package stops asking.

| `eval`                         | Generates code          | Uses it                 |
| ------------------------------ | ----------------------- | ----------------------- |
| `'hot'` (default)              | once the schema is busy | at once                 |
| `'eager'` (default in Workers) | in `compile()`          | once the schema is busy |
| `'always'`                     | in `compile()`          | at once                 |
| `false`                        | never                   |                         |

To keep startup short, `'eager'` covers only the first 250 or so subschemas in an isolate, so compile the busiest schemas first.

## Memory

Compiling fresh schema objects for every request does not make memory grow. A validator is freed with its schema, unless the schema has an `$id`:

- `SchemaValidator` keeps the last 256 of those.
- An Ajv class keeps all of them, as Ajv does, at a few kB each, until you call `removeSchema`. Set `addUsedSchema: false` to keep none.

Equal schemas share their compiled form through a table of bounded size.

## Performance

<!-- bench:start -->
<!-- bench:end -->

## Differences from Ajv

These throw:

- Ajv's code generator: `_`, `str`, `KeywordCxt` and the like, and the `code.source` and `code.process` options.
- Compiling a schema that uses a keyword with `code` or a generated error. That rules out `ajv-errors`, and `typeof`, `regexp`, `transform`, `patternRequired`, `deepRequired` and `select` from `ajv-keywords`. Keywords with `validate`, `compile` or `macro` work, and so does the real `ajv-formats`.
- Compiling a schema that uses an asynchronous keyword or format. Other `$async` schemas work.
- JSON Type Definition, standalone code, draft-04 (`schemaId: 'id'`), and imports of Ajv's other files.
- A broken reference or malformed keyword in a subschema that Ajv skips because it has no effect, such as an `if` without `then` or `else`.

These follow the specification where Ajv does not, so verdicts and errors can differ:

- `unevaluatedItems` and `unevaluatedProperties` beside `contains`, `if`, `anyOf`, `oneOf`, `dependentSchemas`, `discriminator` or a recursive `$ref`.
- `$dynamicRef` and `$recursiveRef`.
- `multipleOf` divides in decimal, so 0.3 is a multiple of 0.1.
- `toString`, `constructor`, `__proto__` and `""` are ordinary property names.
- `const`, `enum` and `uniqueItems` compare objects without a prototype like any others.
- `contains` and `uniqueItems` apply to every array, including an empty one or one shorter than its tuple.
- The `$vocabulary` of a custom meta-schema counts.
- An empty `enum` compiles, strict mode knows `$anchor`, an `$id` inside an unknown keyword is not an identifier, and a schema can refer to its own root with `addUsedSchema: false`.

These differ without throwing:

- The `uriResolver`, `next`, `unevaluated` and `dynamicRef` options are ignored, as are those that only tune generated code. Use `Ajv2019` or `Ajv2020` for the newer keywords.
- A non-enumerable property of a plain object can be ignored unless it is required. Getters on class instances are seen.
- The meta-schemas, including those in `dist/refs`, have no annotations, defaults or formats, so a `$ref` to one checks no formats and fills in no defaults.
- Other schemas cannot refer to an `$id` inside a schema that has neither an `$id` nor a key itself, or to a schema that failed its meta-schema.
- Strict mode reports each finding once. Their order and exact location can differ, and so can `strictRequired` when neighbouring subschemas define the property.
- Without `allErrors`, a failed branch that has both `if` and `patternProperties` can report more errors.
- A `$data` reference that climbs too far may go unnoticed in a `$ref` target that is used at two depths.
- Coercion inside `propertyNames` never writes to the data.
- `ajv.RULES`, `ajv.scope` and `validate.evaluated` do not exist, `getKeyword` returns `true` for a built-in keyword, and `addFormats.get` can return a function where `ajv-formats` returns a `RegExp`.
- `JSONSchemaType` accepts some schemas that Ajv's type rejects.

As in Ajv, and unlike the specifications, keywords beside a `$ref` apply in draft-07 and draft-06, and the class decides the dialect of a referenced document.

## Untrusted schemas and data

- Nothing in a schema becomes code, other than as a quoted string or a number.
- References that would take exponential time are cut short by remembering verdicts. A repeated failure is then summarised as one `$ref` error.
- Options that change data, `verbose`, `$data`, custom keywords and `formatMinimum` with its siblings cannot remember verdicts. They throw a `RangeError` after too many steps.
- After 100,000 errors in one call, or fewer with very long paths, further lists of errors are shortened. The verdict is not affected.
- `compile()` throws for a schema whose references expand it to many times its own size.
- As in Ajv, a `pattern` can backtrack for a long time. Pass a linear-time engine as `code.regExp` to the Ajv classes to prevent that.
- As in Ajv, very deep data or an endless chain of references can throw a `RangeError`.

## Development

`pnpm check`, `pnpm build` and `pnpm test` work as in the other packages. The tests run the required cases of the official JSON Schema test suite, compare against Ajv, and start real Workers in workerd.
