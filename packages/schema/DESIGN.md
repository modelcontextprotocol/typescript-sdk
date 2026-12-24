# Design

An MCP server has many schemas, calls each one rarely, and may live in a short-lived isolate. Generating a function for each schema suits that badly: every function costs time and memory up front, and has to warm up alone.

Here, all schemas share a few small loops, so one warm-up serves every tool. The loops follow the value's keys, and consult the schema only where there is data. Only a schema that turns out to be busy gets code of its own.

## The engine

These files are in `src/engine`.

1. **Compiling makes rules** (`build.ts`, `rule.ts`). One walk copies what each reachable subschema means into a rule, resolves references and throws for a bad schema. A subschema with only a `type` shares one rule with all others like it. `$dynamicRef` is resolved here too, with a copy of the rule for each dynamic scope that matters.
2. **A property is a slot in a ring** (`scan.ts`). The next key of an object is usually the next slot, so lookup is one comparison. A slot has a bit mask of the kinds of value that it accepts outright. `required` is a subtraction whose remainder names the missing keys. Errors come from the same pass, and are put into Ajv's order by rank.
3. **Combinations are evaluated by recursion** (`walk.ts`). Once a union has been used a few times, a table finds its possible branches from a constant or a tag property (`tags.ts`).
4. **Rare keywords are split off** (`split.ts`). A rule with `patternProperties`, `contains` or the like becomes an ordinary rule and one extra test.
5. **The walker does the rest** (`walk.ts`, `keywords.ts`). It goes keyword by keyword in Ajv's order, mostly to explain a failure.
6. **Errors are found as faults** (`errors.ts`). A fault points to the parts of its error that never change. At the end of a call, the classes make Ajv's objects from the faults, and `SchemaValidator` makes its message.

After the first few hundred schemas, equal ones share a validator (`share.ts`). That is for gateways, and for servers that compile on every request. `SchemaValidator` compares the schemas themselves, and so skips the compile. The classes compare the built rules, which also reflect their options and formats.

## Busy schemas

`validator.ts` counts the work that the shared loops do for each schema. Once that is enough, and the schema has about one call in 150 or large payloads, it can get one of two things:

- **Generated code** (`emit.ts`), where `eval` is allowed.
- **Stamped loops** (`stamp.ts`), where it is not. V8 optimises each function in a source file separately, and treats what it closes over as constant if it is instantiated once. `blanks.js`, written by `scripts/writeBlanks.mjs`, ships identical copies of a few small loops for that purpose. A copy cannot be reused, so when they run out, further schemas stay on the shared loops.

Stamped loops only find what is wrong. Generated code also reports the commonest errors, in Ajv's order, so that the first can end the call. Both leave anything unusual to the shared code.

Code takes more memory than rules do. Whenever some is generated for a busy schema, the schemas that have long been idle give theirs up. Idleness is counted in calls, so it does not depend on time or garbage collection. A schema that comes back keeps its code eight times as long, and after five returns is no longer checked for idleness. `SchemaValidator` can also evict code of either kind, along with the rest of what calls have added. It then makes no more until schemas have been found busy once for every four rules of the code that was evicted. That debt belongs to the isolate, so it also covers a schema that is compiled again, and a call pays at most once.

## Untrusted input

`SchemaValidator` runs everything on a meter (`meter.ts`). Each loop charges for what it does, and when the allowance runs out the meter throws, so that no `not` or `if` can mistake that for a failure. The `allowance` option is the meter's scale, by which the limits are multiplied. Stamped loops and generated code are not metered, so they are given only to schemas that go over each value a few times at most (`load.ts`). A tagged union counts as its heaviest branch, because generated code tests the tag first.

A call that takes many steps, or a twentieth of its free units, starts to remember costly verdicts. Once it has left out an error, it no longer repeats a costly explanation, nor explains the other branches of a union if the type or the tag leaves only one. Paths are kept only as far as the message shows them.

Some keys cost the runtime far more than their text suggests. An object's integer keys are charged for the slots that they can skip, tables of names keep numerals from colliding (`names.ts`), and a property name that is too long to be hashed is refused.

Patterns run in a backtracking matcher that charges for its steps and remembers where it has been (`pattern.ts`). Its programs are made on first use, and are all dropped when they take too much memory.

The client compiles every tool in a list at once, and keeps the validators and the errors, so a limit for each schema is not enough (`src/provider`):

- A compile's allowance is in proportion to the schema's text. One that needs more draws on a pool that lasts until the caller yields. One that refers to another schema also draws for the text that it reaches.
- The targets of a long chain of references are built afterwards, so that the chain does not use up the stack.
- The meter also counts what a compile keeps. A schema that keeps a lot for its text is stored as text, and its compiled form lives in a small cache. For that count to be right, compiles do not reuse each other's rules.
- Calls add to a compiled schema: error text, the walker's steps, tables of branches and code. A metered call lists these (`growth.ts`), and once they are much for the schema's text, they are undone when other schemas have grown enough.
- That cache outlasts validators, so it counts what it can reach: the rules, their strings, and what a shared schema is compared by. The stored text and the documents that a schema refers to belong to the validator alone. There is one cache for each `allowance` in use.
- A schema never evicts its own compiled form. Heavy schemas that do not fit in the cache together can evict each other, and a call then starts with a compile, which has a limit of its own.
- A schema object keeps its validator alive, and so the documents that it refers to. If such a schema is kept for its `$id`, its root is copied, or a chain of them would never be freed.
- The error that `getValidator` throws is a short copy, because the original's stack trace holds on to what was being built.

## Around the engine

- `src/ajv` has Ajv's classes: the schema registry, strict mode, meta-schemas and keyword definitions. A quick structural check accepts ordinary schemas, so a meta-schema is compiled only when that check is unsure.
- Strict mode sees each object subschema through the host's `visit`, with the keyword and key that lead from the parent: `('properties', 'a')`, `('anyOf', '0')`, `('not', undefined)`, `'$ref'` and the reference, or `('', undefined)` for the root. A reference's target is read again under a state that is null or has `optional`.
- Features that change data or need to know where a value is, such as `coerceTypes`, `useDefaults`, `$data` and custom keywords, run in a subclass of the walker (`place.ts`, `extensions.ts`). Other schemas do not pay for them. The shared loops go first where they can show that a value is valid and needs no change, and ordinary objects and arrays are changed in one pass.
- In the classes, what a `$ref` leads to is built once for an instance and reused by later compiles, until a format or keyword is added or schemas are removed. A schema with a `$dynamicAnchor` gets its own copy of what it reaches.
- `src/formats.ts` has the formats.
- `src/provider.ts` adapts the engine to the SDK. It and the classes each have their own subclass of the builder, so that neither bundles the other's features. `src/entries` mirrors Ajv's import paths.

The meta-schemas in `src/ajv/meta` are the JSON Schema project's, as Ajv 8.20 ships them, without annotations, defaults and formats. See [NOTICE](NOTICE).

## Compatibility

Where Ajv departs from the specification on purpose, this package follows Ajv. Where Ajv has a bug, it follows the specification. `test/ajv` runs the same inputs through both, and fails on any difference that `test/ajv/allowed.ts` does not list.

## Trade-offs

- A schema with rare keywords can be slower than in Ajv, and so can a long array of simple values without generated code.
- With a few small schemas, reporting every error takes about as long as in Ajv. Without `allErrors`, Ajv is usually faster, and so it is when a union fails.
- The matcher that `SchemaValidator` uses for patterns is several times slower than `RegExp`.
- Options that change data are slower than in Ajv, most of all for unions.
- Sharing loops also shares V8's feedback about them. An object that V8 stores as a hash table, or one with integer keys, slows the main `for-in` loop for the life of the isolate. Schemas that describe maps use a separate loop for that reason.
- Several ways of running a rule make for more code, and they have to agree. `test/tiers.test.ts` checks that they do.
