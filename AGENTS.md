# Working in this repo

Read this before changing code. `bun run check` builds the package and dashboard, lints, typechecks and runs the tests. It must pass before a push. The architecture test enforces layer imports.

## Keep private information out

This repo is public. Never include information from work or other private repos in anything that lands here or on its GitHub: loopies, examples, docs, comments, tests, fixtures, branch names, commit messages, and PR or issue titles, descriptions and comments. That covers names as well as values: companies, clients, people, projects, internal hosts and paths, tickets, and stored secret names.

Use invented names such as `github-personal` and `GITHUB_TOKEN`. When a private workflow prompts a change, describe the general problem and leave out where it came from. Before each commit, push or PR, read the diff, the message and the PR text for private names. Deleting one later leaves it in the history.

## Where code goes

```text
packages/core/src/       graph contracts, validation and pure engine/ reducer.
packages/contract/src/   browser-safe wire schemas, routes and views.
packages/sdk/src/        compile-only graph builder, descriptors and parsers.
packages/runtime/src/    os/, http/, host/, store/, executor/, service/ and local/ adapters.
packages/compiler/src/   restricted author evaluation and artifact compilation.
packages/cli/src/        HTTP commands and daemon control.
packages/loopy/src/      thin public re-exports; the bin is the vendored @loopy/cli entry.
packages/*/_tests_/      each package's tests and fixtures, beside the owner they test.
packages/loopy/_tests_/  architecture test and opt-in acceptance/.
apps/dashboard/src/      contract-backed backend, routes, components and display helpers.
apps/dashboard/dev/      demo script that seeds a throwaway daemon.
apps/site/src/           marketing site.
apps/*/_tests_/          each app's tests.
tools/anti-slop/         custom ESLint rules; their tests run under bun run lint.
scripts/                 repository build and global-install orchestration only.
```

The workflows in `examples/` use the public graph builder. The root typecheck covers the definitions and their executable modules.

The public entries are `@hatimcodes/loopy` for the builder, `@hatimcodes/loopy/engine` for the reducer, `@hatimcodes/loopy/local` for daemon, service and store composition, and `@hatimcodes/loopy/contract`, which re-exports the whole main contract entry. The dashboard imports only `@loopy/contract` from the implementation packages. `@loopy/contract/server` holds artifact validation and SSE framing and is not public. `@loopy/contract/worker` exposes just the codecs and limits the isolated worker needs.

Within each package, imports are relative and extensionless without `/index`. Across packages, use explicit `@loopy/*` exports declared in workspace dependencies. Production source must never reach another package through a relative source path or import the public `@hatimcodes/loopy` distribution. White-box integration tests may reach implementation files directly. These internal paths are not public package APIs.

Core has no workspace dependencies. Contract and SDK depend on core. Runtime depends on core, contract and SDK. Compiler depends on runtime and SDK as well as core and contract. CLI composes those owners. The public distribution re-exports supported APIs and owns no business logic. The build vendors private implementation modules and declarations into the published tarball and rewrites private specifiers so installation needs no unpublished packages.

Inside runtime, host depends on core and engine, service on core, contract and http/, store and executor on core, contract and os/, os/ on core only, and http/ on nothing. Os owns processes, sandbox profiles, secret files, durable files and pid locks and is exported as `@loopy/runtime/os`. Http owns bounded body reads and bearer comparison for runtime HTTP edges. Local composes these modules and uses SDK descriptor types for type generation. Runtime layers use their target's public barrel. `@loopy/sdk/graph-host` is the compiler's trusted entry for evaluation. Author definitions import `@hatimcodes/loopy`, and the compiler rejects every other bare specifier. Architecture tests enforce package exports, declared dependencies, the package DAG, runtime layer imports and browser portability.

Ownership paths below are relative to their named package source. The runtime sections use the os/http/host/store/executor/service/local subdirectory names; engine lives under core/src/engine.

## Ownership

- `core/graph/` owns graph nodes, edges, refs, execution keys and node runs. Run ids pin one revision; execution keys include ordered scope tuples.
- `core/executor.ts`, `effects.ts` and `store.ts` own execution results, durable effects and the persistence contract. A failed node stores its error code and message, which `rescue` binds for its handler. `core/graph/secrets.ts` owns secret bindings from environment variables to stored names. `core/record-spec.ts` owns record fields, out-schema checks and the inline output cap.
- `engine/state.ts` owns reducer state, input events and `nextDeadline`, the time a run must step again; `step.ts` owns transitions; `traversal.ts` and `control.ts` evaluate lexical sequences and scoped controls; `invoke.ts` emits the dispatch and entropy requests that `effects.ts` types; `spec.ts` builds execution specs; `input.ts` captures the input view each execution records; `immediate.ts` settles nodes that need no executor; `node-run.ts` and `failure.ts` write node runs and failures; `resolve.ts` resolves scoped data; `retry.ts` owns backoff.
- `host/turn.ts` loads persisted node runs, calls the reducer and commits durable effects once. It can reuse a weak reference to the last committed node list within one activation. Fences, waiting hooks or reclamation force a reload. The store and executor only receive copies, so an adapter cannot change that list. `host/activation/` drives the turns, admits rate limits and dispatches work. Core `lease.ts` owns claim and bounded release for host activation. Local activation dispatches work after each committed turn. Each dispatched execution reconciles its receipt before starting new work. Validation failures do not retry. Retries retain the running lease and persist `nextRetryAt`.
- `host/daemon.ts` stops within `STOP_GRACE_MS`: it dispatches nothing new, lets running attempts finish, then interrupts the rest and releases their leases. `executor/worker-snapshot.ts` pins the prebuilt worker at daemon start (bundling it in source checkouts) so an upgrade never swaps the code a running daemon executes.
- `host/daemon.ts`, `daemon-activation.ts`, `subscription.ts`, `pool.ts`, `schedules.ts` and `heartbeat.ts` coordinate due work and leases without author callbacks. `subscription.ts` uses a store's `subscribeWake`, which carries no records, and falls back to full events. `schedules.ts` is the one firing owner: a due slot fires once when at most a minute late and is skipped otherwise.
- `store/` separates events, runs, nodes, logs, waits, rate limits, schedules and `query/` dashboard reads. `apply` fences the owner and commits node writes, attempts, scope summaries, log usage, wait registration, suspension, run outcomes and outbox rows in one transaction. `SqlRunStore` is a facade over table modules that take one connection context, with every effect kind handled in `apply.ts`. `owner-policy.ts` owns `leaseExpiresAt`. Stores read time from Effect's Clock. Tests use the same store on in-memory SQLite.
- `store/schema/fresh.ts` owns the schema 17 DDL and its only version marker, `meta.schema_version`. Existing stores gain the schedule source binding on open after the frozen 15-to-16 step, when required. `schema/legacy.ts` moves local homes at `user_version` 13, 14 and 15 onto the meta marker without dropping records or changing the epoch, and rejects other populated schemas without resetting them.
- `core/executor.ts` owns the execution spec. Command specs carry resolved settings and every platform variant; the executing host renders argv for its own platform. `attemptBudgetMs` is the one outer deadline for the local worker.
- `executor/local.ts` reconciles receipts and resolves declared secrets within the attempt deadline. `worker-launch.ts` scopes reusable workers to one activation. `worker-client.ts` routes private IPC by attempt, and `worker.ts` gives each request a separate cancellation signal and `ExecutionWorker`. `execution.ts` runs each author program in its own process. `receipts.ts` owns exclusive started and atomic finished receipt files. `command-logs.ts` and `bundle-logs.ts` share the attempt log budget. `protocol.ts` decodes bundle results and interprets command exits. Live records are an ordered prefix of the finished receipt. Store writes fence each attempt and reconcile that prefix without duplication. A dead worker with an unfinished receipt fails as uncertain. The run snapshot reports uncertainty across every scope.
- `os/fs.ts` owns durable files (exclusive writes, atomic replace, exclusive link publication, directory sync, bounded reads) and process liveness. `os/file-lock.ts` and `os/pid-lock.ts` own OS file locks and guarded pid locks. `os/secrets.ts` coordinates private file checks, authenticated encryption and key lookup in `secret-file.ts`, `secret-vault.ts` and `secret-keyring.ts`. `secret-redactor.ts` masks declared values. Use fixture keyrings for automated tests.
- `os/process.ts`, `spawn.ts` and `sandbox/` own OS processes, bounded capture, process groups, sandbox profiles and workspace refusals. `sandbox/tool.ts` resolves the one sandbox tool for commands and bundles, and the compiler evaluates author source under the bundle profile. Bundles always have restricted filesystem access; mode controls network. Only declared secrets are injected into bundle environments.
- `http/` owns bounded body reads and constant-time bearer comparison. Service routes read every request body through it.
- `sdk/graph/` owns compile-only construction. `sdk/shell/` supplies descriptor data and parser implementations, with no executable step path.
- `compiler/restrict.ts` inspects author imports and `ast.ts`, `rules.ts` and `statements.ts` enforce builder syntax. `module-imports.ts` resolves and checks module imports, `source-paths.ts` holds the Bun plugins that resolve tsconfig paths and keep each module's `import.meta`, `module.ts` checks code exports, `evaluate.ts` imports one restricted snapshot, `bundle.ts` produces executable bundles, `capture-source.ts` captures source for the dashboard, `step-notices.ts` finds steps that hide several actions using `module-effects.ts` and `effect-scan.ts` and never fails a compile, and `core/revision.ts` hashes the canonical graph and bundles.
- `local/save-compiled.ts` validates and stores private bundles and historical graphs before publishing registry metadata. `local/registry.ts` owns paths and source identity, and fails on registry entries in an old format.
- `service/` owns mutations, queries, schedules, definition summaries and wire views over injected stores and registries. Hook signals validate and resolve durable waits atomically. Snapshots expose node runs and hook history. Cancellation is a store request: `requestCancel` ends an unowned run with no node runs and otherwise sets the run `cancelling`. The owning host then runs a cancelling turn: the reducer flags each running attempt and emits `abort`, activation aborts that dispatch with `ExecutionCancelled`, the worker terminates that attempt’s process group and seals an interrupted claim as `uncertain`, and `finally` cleanup runs once the attempts settle. A cancelling run never suspends, and `apply` fences a turn that read the run before the request. `local/service.ts` composes filesystem registry, secrets and type generation with this portable service. `service/events.ts` owns SSE cursor validation, replay and live transaction delivery.
- `contract/` owns the shared wire shapes. Logs retain a per-run sequence for HTTP cursors and use execution key, attempt and index for identity. Schedules use `version` for optimistic concurrency; `revision` names graph hashes. `client.ts` builds and decodes route requests for the CLI, dashboard and dev tools. `run-rules.ts` holds the pause, resume and cancel rules the service and dashboard share.
- `local/server/` owns the local listener, origin and bearer checks, and dashboard assets. `local/daemon/index.ts` composes the daemon, `local/daemon/claim.ts` claims its home with a pid lock and waits out brief lock checks, `local/daemon/file.ts` owns daemon discovery, `local/daemon/handover.ts` stops a running daemon for install, stop and restart only after it answers its discovery token, `local/daemon/install.ts` owns stop and restart across services and autostarted daemons, `local/daemon/log.ts` owns the private daemon log, and `local/daemon/managers.ts` holds one launchd and one systemd service manager.

## Patterns to follow

Validate untyped data once at its boundary. Reuse core validators and the `@loopy/runtime/os` file helpers. Infer types where possible. Schemas own wire types. Use interfaces for contracts implemented by classes. Use explicit unions for states, events, effects and outcomes. Avoid casts and `any`.

Use braces for branches and loops. Keep files near 250 lines, with one responsibility each. Comments explain the reason for a choice. Use plain prose without em dashes. Errors explain what failed and what to do next.

Every CLI data command uses the daemon HTTP client. Save compiles locally and transfers graph artifacts. Only daemon control opens SQLite. No command imports author definitions into the daemon.

The reducer accepts time through events and performs no I/O, clock reads or randomness. Persist an execution before dispatch. Fence completions by execution key and attempt and writes by owner token. Never repeat an effect with a started receipt. Reconcile it first.

Do not add compatibility paths or migrations for discarded databases. The legacy local SQLite upgrade and its exit condition belong to the [runtime README](packages/runtime/README.md#retained-data).

## Tests and isolation

A test lives in the `_tests_` of the package or app it tests and imports that owner relatively. A test that needs a higher package lives with the lowest owner allowed to import it: the engine suites that build graphs with the builder live in `packages/sdk/_tests_`, and core tests use graph fixtures instead. `packages/loopy/_tests_` keeps only the architecture test and acceptance. The root `test` script runs every package and app test root, and the architecture test fails when one is missing. `tools/anti-slop/_tests_` runs under `bun run lint`.

A fixture shared by several roots lives in the lowest owner all its users may import: graphs, run records and engine helpers in `packages/core/_tests_/fixtures`; temp roots, scopes, waits, clocks, bundling, stores, compiled bodies, executors and HTTP servers in `packages/runtime/_tests_/fixtures`. Packages never export test helpers. Tests cover core transitions and durable boundaries. Use temporary homes and injected executors and clocks. Keep server, SSE, schedule and CLI tests passing when contracts change. Remove tests for deleted behavior with their implementation.

Tests allocate directories with `qualityTestRoot` from `packages/runtime/_tests_/fixtures/quality-test-root.ts`. It creates a unique child of `.loopy/quality-tests`, or of the system temp root with `outsideCheckout` for exact sandbox-stderr tests. Each root gets its own `.loopy/loopies` project marker, so no ancestor registry is selected, and goes away with the test. `fixtures/test-scope.ts` owns that lifetime: `fixtureScope`, `runScoped` and `onCleanup` release with the running test, `fileScope` with the file. `fixtures/wait.ts` waits on observable conditions (`until`, its Effect form `eventually`, `waitForFile`, `waitForExit`, `bounded`). `fixtures/bundle.ts` bundles for the browser in a child bun. `fixtures/clock.ts` provides a fixed Effect clock.

For verification runs, inject fixture Loopy homes and sanitize child environments to prevent personal-state access. Give fixture projects explicit registry markers. Do not set global `TMPDIR` for legacy sandbox tests. Use isolated state and port 0 for ephemeral Bun servers. Dispose owned processes before removing only that fixture's state. Keep historical evidence separate from disposable test output.
