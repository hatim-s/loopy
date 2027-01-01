# Anti-slop source

The 18 generic rules, shared helpers and ESLint Stylistic files come from
[anti-slop at c44ef22](https://github.com/dmmulroy/anti-slop/tree/c44ef22ca116d0ba62a3ff663a0bd13a3f3fa40b/src).
Both MIT licenses are preserved.

## Local changes

- Node loads the emitted ESM directly. The port uses ESLint's per-file
  `create` hook and `range` offsets in place of Oxlint's wrappers and byte offsets.
- The rules index TypeScript ESLint's resolved references once per parsed file.
  Type arguments bind to their declarations so shadowed names stay separate.
- The module-mocking rule also checks Bun's `mock.module`, `vi.mock` and
  `jest.mock`. Function mocks and spies remain available.

## Running the checks

`bun run lint` runs Biome, ESLint and the adapted RuleTester suites in
`_tests_/`. ESLint enables all 18 rules at error severity and skips the
vendored plugin itself. Run `node tools/anti-slop/_tests_/run.mjs` to test
just the plugin.

Biome checks formatting, imports and Effect composition with lintEffect.
Its `noAccumulatingSpread` rule catches spread copies in reducers. The local
ESLint rule covers copies made by methods such as `concat` and `slice`.
Typed ESLint checks cover type-only exports, thrown errors, unhandled promises,
duplicate union and intersection members and redundant assertions.
`bun run typecheck` checks Effect types with `effect-tsgo`.

Boundary predicates and assertion functions may use runtime `typeof` via
the upstream `allowInTypeGuards: true` option. Ad hoc narrowing remains an error.

## Documented boundary validators

Local option `allowDocumentedBoundaries: true` is enabled for unknown parameters,
unknown dictionary values, and runtime `typeof` checks. A directly attached
`BOUNDARY: <external source and checked contract>` comment identifies the owning
function, type alias, interface, or variable declaration. It does not propagate
into nested callbacks/declarations, and a file-level comment grants no exemption.
`any`, `object`, empty-object dictionaries, and unknown return values remain strict.
Only annotate real untrusted-input validation. Internal application data keeps
named domain types. Boundary comments are reviewed alongside parser tests.
