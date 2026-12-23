# Official test suite

`vendor/` is an unmodified copy of `validation/tests` from the
[JSON Schema Test Suite](https://github.com/json-schema-org/JSON-Schema-Test-Suite) at commit
`5010d028b8ad1ae1cce4ee85e495730cd38f374a` (MIT), without `proposals/`, which covers no released dialect.

- `pnpm conformance` prints the pass counts and every failure. Narrow it with
  `--engine codegen` or `--dialect 2020-12`.
- Every test that applies to a supported dialect runs on both engines. None is skipped.
- `known-failures.ts` lists the optional tests that fail, with the reason. The test run breaks if the
  real failures differ from that list in either direction.
