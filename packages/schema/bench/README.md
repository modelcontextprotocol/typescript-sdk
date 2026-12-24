# Benchmarks and profilers

```sh
pnpm bench        # everything; rewrites BENCHMARKS.md and the table in README.md
pnpm bench:quick  # GitHub's schemas, one round; prints the tables and writes nothing
pnpm bench --only schema,ajv --suite github,playwright --rounds 5
pnpm bench --corpus path/to/other/data
```

Run them on a quiet machine, with Node 24. Bun is measured too when it is installed. The [corpus](corpus/README.md) has its own refresh command.

## Adding a competitor

Add a file to [adapters](adapters) and a line to [libraries.ts](libraries.ts).

pi-schema and ata-validator are bundled from the commits pinned in [competitors.ts](competitors.ts), ata without its optional native add-on. They are left out until you fetch them:

```sh
pnpm bench:fetch
```

## Profiling

`pnpm run profile <tool>` profiles one workload and saves the result in `profiles/`.

| Tool      | Answers                                                                                           |
| --------- | ------------------------------------------------------------------------------------------------- |
| `cpu`     | Which functions take the time? Saves a `.cpuprofile` for Chrome DevTools.                         |
| `alloc`   | What allocates, garbage included?                                                                 |
| `pprof`   | Which lines take the time, and what do compiled validators retain? Open with `go tool pprof`.     |
| `deopt`   | What makes V8 throw optimised code away?                                                          |
| `perf`    | How much time goes to V8's builtins and inline caches? Needs Linux `perf`, or its path in `PERF`. |
| `workerd` | The same as `cpu`, inside the Workers runtime.                                                    |

| Option       | Values, default first                                                                            |
| ------------ | ------------------------------------------------------------------------------------------------ |
| `--lib`      | `schema`, or any other adapter                                                                   |
| `--suite`    | `github`, any other corpus id, or `all`                                                          |
| `--workload` | `valid`, `burst`, `invalid`, `mixed`, `errors`, `parse`, `compile`; for SDK providers, `rebuild` |
| `--phase`    | `startup` or `request`: when `workerd` compiles the schemas                                      |

```sh
pnpm run profile cpu --lib schema-no-eval --suite all --workload errors
```
