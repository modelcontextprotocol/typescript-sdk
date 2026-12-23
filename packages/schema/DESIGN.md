# Design

An MCP server has many schemas, calls each one rarely, and may live in a short-lived isolate. Generating a function for each schema suits that badly: every function costs time and memory up front, and has to warm up alone.

Here, all schemas share a few small loops, so one warm-up serves every tool. The loops follow the value's keys, and consult the schema only where there is data. Only a schema that turns out to be busy gets code of its own.

## The engine

These files are in `src/engine`.

1. **Compiling makes rules** (`build.ts`, `rule.ts`). One walk copies what each reachable subschema means into a rule, resolves references and throws for a bad schema. A subschema with only a `type` shares one rule with all others like it. `$dynamicRef` is resolved here too, with a copy of the rule for each dynamic scope that matters.
2. **A property is a slot in a ring** (`scan.ts`). The next key of an object is usually the next slot, so lookup is one comparison. A slot has a bit mask of the kinds of value that it accepts outright. `required` is a subtraction whose remainder names the missing keys. Errors come from the same pass, and are put into Ajv's order by rank.
3. **Combinators are fused** (`fuse.ts`). Each subschema that applies to a value through `$ref`, `allOf`, `anyOf`, `oneOf`, `not` or `if` gets one bit. One pass over the value sets the bits that fail, and the logic is then mask arithmetic. Types and constants become lookup tables, so tagged unions need no special case. A rule is fused once it has been used a few times.
4. **Rare keywords are split off** (`split.ts`). A rule with `patternProperties`, `uniqueItems` or the like becomes an ordinary rule and one extra test.
5. **The walker does the rest** (`walk.ts`, `keywords.ts`). It goes keyword by keyword in Ajv's order, mostly to explain a failure. In a combination, it visits only the branches whose bits failed.

Features that change data or need to know where a value is, such as `coerceTypes`, `useDefaults`, `$data` and custom keywords, are the walker's too (`extensions.ts`). The shared loops go first where they can show that a value is valid and needs no change. Other schemas do not pay for these features.

After the first few hundred schemas, equal ones share a validator (`share.ts`). That is for gateways, and for servers that compile on every request.

## Busy schemas

`validator.ts` weighs each schema's share of the traffic, its size, how often it fails and how large its values are, and can give it one of two things:

- **Generated code** (`emit.ts`), where `eval` is allowed.
- **Stamped loops** (`stamp.ts`), which need no `eval`. V8 optimises each function in a source file separately, and treats what it closes over as constant if it is instantiated once. `blanks.js`, written by `scripts/writeBlanks.mjs`, ships identical copies of a few small loops for that purpose. A copy cannot be reused, so when they run out, further schemas stay on the shared loops.

Both only find what is wrong. They leave errors and anything unusual to the shared code.

## Around the engine

- `src/ajv` has Ajv's classes: the schema registry, strict mode, meta-schemas and keyword definitions. A quick structural check accepts ordinary schemas, so a meta-schema is compiled only when that check is unsure.
- `src/formats.ts` has the formats.
- `src/provider.ts` adapts the engine to the SDK without the classes, and `src/entries` mirrors Ajv's import paths.

The meta-schemas in `src/ajv/meta` are the JSON Schema project's, as Ajv 8.20 ships them, without annotations, defaults and formats. See [NOTICE](NOTICE).

## Compatibility

Where Ajv departs from the specification on purpose, this package follows Ajv. Where Ajv has a bug, it follows the specification. `test/ajv` runs the same inputs through both, and fails on any difference that `test/ajv/allowed.ts` does not list.

## Trade-offs

- Without generated code, a long array of simple values, or a schema with rare keywords, can be slower than in Ajv.
- Options that change data can be slower than in Ajv, most of all for unions.
- Sharing loops also shares V8's feedback about them. An object that V8 stores as a hash table, or one with integer keys, slows the main `for-in` loop for the life of the isolate. Schemas that describe maps use a separate loop for that reason.
- Several ways of running a rule make for more code, and they have to agree. `test/tiers.test.ts` checks that they do.
