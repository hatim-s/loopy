# Contributing

Bun 1.4 or newer. Run `bun install`, then `bun run check` before pushing. It builds, lints, typechecks and runs the tests. Read [AGENTS.md](AGENTS.md) for code ownership and conventions.

`bun run lint` runs Biome's Effect rules, ESLint and the anti-slop rule tests. The selected Effect rules check composition and resource lifetimes while allowing explicit public types, named helpers and deferred `Effect.sync` calls. `bun run typecheck` runs Effect diagnostics on the full workspace and the portable entry points. After building, `bun run typecheck:package` checks the emitted public declarations with strict library checking. `bun run check` runs both.

Six private workspace packages own core, contracts, SDK, runtime, compiler and CLI. The thin public distribution, `packages/loopy`, exposes `@hatimcodes/loopy` for the compile-only graph builder, `@hatimcodes/loopy/engine` for the reducer, `@hatimcodes/loopy/local` for local daemon, service and store composition and `@hatimcodes/loopy/contract` for wire schemas. The dashboard views saved loopies, runs, node executions and logs. Author definitions in TypeScript.

Core, engine, contract (with its server entry), service, host and the portable store entry stay portable. The portable typecheck, browser-bundle test and architecture test enforce these boundaries. The SDK imports core and builds graph data without executing author work. Service owns mutations, schedules and views over injected stores and registries. Local composes service, host, store, executor and os with registry paths. Os owns subprocesses, sandbox profiles, secret files and durable files.

Follow [AGENTS.md](AGENTS.md#tests-and-isolation) for test roots, fixture isolation and teardown. The dashboard demo script lives in `apps/dashboard/dev`. Root `scripts/` contains only build and global-install commands. Run `bun run acceptance:local` after a core or runtime refactor and `bun run acceptance:package` after changing distribution or resource paths.

Host and store invariants:

- A run pins its input, workspace and graph revision. Execution keys include ordered scopes.
- Persist execution before dispatch. Reconstruct from node runs and reconcile receipts before acting.
- Fence run writes by owner token and completions by execution key and attempt.
- Never repeat a started effect after a crash. Reconcile its original worker; an unresolved outcome fails uncertain. External side effects still need idempotency.
- Logs use execution key, attempt and index for identity and a per-run sequence for HTTP cursors.
- Native SQLite schema 17 upgrades retained homes at schemas 13 through 16 without dropping records or changing the epoch. Other populated unsupported schemas fail closed and must be preserved for migration. Do not recreate tables as an upgrade strategy.
- Sandbox execution fails closed.

See the [runtime README](packages/runtime/README.md#retained-data) for retained SQLite upgrade rules.
