# Design

An MCP server has many schemas, calls each one rarely, and may live in a short-lived isolate. Generating a function for each schema suits that badly: every function costs time and memory up front, and has to warm up alone.

Here, all schemas share a few small loops, so one warm-up serves every tool. The loops follow the value's keys, and consult the schema only where there is data. Only a schema that turns out to be busy gets code of its own.

## The engine

These files are in `src/engine`.

1. **Compiling makes rules** (`build.ts`, `rule.ts`). One walk copies what each reachable subschema means into a rule, resolves references and throws for a bad schema. A subschema with only a `type` shares one rule with all others like it. `$dynamicRef` is resolved here too, with a copy of the rule for each dynamic scope that matters.
2. **A property is a slot in a ring** (`scan.ts`). The next key of an object is usually the next slot, so lookup is one comparison. A slot has a bit mask of the kinds of value that it accepts outright. `required` is a subtraction whose remainder names the missing keys. Errors come from the same pass, and are put into Ajv's order by rank.
3. **Combinators are fused** (`fuse.ts`). Each subschema that applies to a value through `$ref`, `allOf`, `anyOf`, `oneOf`, `not` or `if` gets one bit. One pass over the value sets the bits that fail, and the logic is then mask arithmetic. Types and constants become lookup tables, so tagged unions need no special case. A rule is fused once it has been used a few times. To bound memory, a rule joins only a few fusions, and wide rules are not merged.
4. **Rare keywords are split off** (`split.ts`). A rule with `patternProperties`, `uniqueItems` or the like becomes an ordinary rule and one extra test.
5. **The walker does the rest** (`walk.ts`, `keywords.ts`). It goes keyword by keyword in Ajv's order, mostly to explain a failure. In a combination, it visits only the branches whose bits failed.

Features that change data or need to know where a value is, such as `coerceTypes`, `useDefaults`, `$data` and custom keywords, are the walker's too (`extensions.ts`). Other schemas do not pay for these features. The shared loops go first where they can show that a value is valid and needs no change. Otherwise `settle.ts` makes the walker's changes, in its order, without building errors, and with generated code for busy objects. If it meets anything unusual, it undoes them and the walker runs.

In the classes, what a `$ref` leads to is built once for an instance and reused by later compiles, until a format or keyword is added or schemas are removed. A schema with a `$dynamicAnchor` gets its own copy of what it reaches.

After the first few hundred schemas, equal ones share a validator (`share.ts`). That is for gateways, and for servers that compile on every request.

## Busy schemas

`validator.ts` weighs each schema's share of the traffic, its size, how often it fails and how large its values are, and can give it one of two things:

- **Generated code** (`emit.ts`), where `eval` is allowed.
- **Stamped loops** (`stamp.ts`), which need no `eval`. V8 optimises each function in a source file separately, and treats what it closes over as constant if it is instantiated once. `blanks.js`, written by `scripts/writeBlanks.mjs`, ships identical copies of a few small loops for that purpose, and of two one-line functions that do the same for tuples, dependencies and conditions. A copy cannot be reused, so when they run out, further schemas stay on the shared loops.

Both only find what is wrong. They leave errors and anything unusual to the shared code.

## Untrusted input

`SchemaValidator` runs everything on a meter (`meter.ts`). Each loop charges for what it does, and when the allowance runs out the meter throws, so that no `not` or `if` can mistake that for a failure. The `allowance` option is the meter's scale, by which the limits are multiplied. Stamped loops and generated code are not metered, so they are given only to schemas that go over each value a few times at most (`load.ts`).

Once a metered call is long, a wide union whose branches have a literal or a literal tag tries only the branches that the value allows (`tags.ts`).

Patterns run in a backtracking matcher that charges for its steps and remembers where it has been (`pattern.ts`). Its programs are made on first use, and are all dropped when they take too much memory.

The client compiles every tool in a list at once, and keeps the validators and the errors, so a limit for each schema is not enough (`src/provider`):

- A compile's allowance is in proportion to the schema's text. One that needs more draws on a pool that lasts until the caller yields.
- The targets of a long chain of references are built afterwards, so that the chain does not use up the stack.
- The meter also counts what a compile keeps. A schema that keeps a lot for its text is stored as text, and its compiled form lives in a small cache. For that count to be right, compiles do not reuse each other's rules.
- Calls add to a compiled schema: error text, the walker's steps, fusions and code. A metered call lists these (`growth.ts`), and once they are much for the schema's text, they are undone when other schemas have grown enough.
- The error that `getValidator` throws is a short copy, because the original's stack trace holds on to what was being built.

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
