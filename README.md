# Loopy

Loopy compiles TypeScript workflow definitions into durable graphs. Save a graph by name, queue a run with typed input, and inspect its executions and logs. Runs pin a graph revision. The host resumes persisted graph state and reconciles execution receipts before dispatching work.

Requires Bun 1.4 or newer. Runtime operations use Effect 4.1.2. The graph builder and reducer remain synchronous.

## Try it

```sh
bun install
bun run check
bun run loopy daemon run
```

Keep the daemon running. Save this as `hello.loopy.ts` in a project with a `loopy` dependency:

```ts
import { format, log, loopy } from "loopy";

export default loopy("hello", {
  input: { name: "string" },
  run: ({ input }) => {
    const greeting = format("Hello, {name}!", { name: input.get("name") });
    log(greeting);
    return { greeting };
  },
});
```

In another terminal:

```sh
bun run loopy graph hello.loopy.ts
bun run loopy save hello.loopy.ts
bun run loopy run hello --name Hatim
bun run loopy runs hello
bun run loopy ui
```

`run` queues work through the daemon API and returns the run record. `ui` prints the authenticated dashboard URL and starts a foreground daemon if needed. A project importing `loopy` needs its own dependency. `bun run install:global` builds and installs a private package archive for CLI use.

## Author graphs

The `run` callback builds a graph during compilation. SDK calls return references to future values. Use `branch`, `switch_`, `map`, `parallel`, `rescue` and `finally_` to construct control flow. Use `code` for separately bundled executable modules and `sh`, `git`, `fs`, `text`, `net` or `archive` for command nodes. The compiler restricts author syntax and evaluates a snapshot; the daemon does not import the author definition.

Input records support `string`, `number` and `boolean`. Suffix an optional field name with `?`. Named CLI flags coerce these types; JSON input is also supported:

```sh
loopy run hello --input-json '{"name":"Hatim"}'
loopy run hello --input-file input.json
```

Choose one input source. Use `--key=value` for dash-prefixed values or `-- --key value` for input names that collide with command options. Definitions may set description, mode, declared secrets and schedule. Sandbox mode is the default. Local saves are available by slug across directories, including definitions with legacy project scope. Saving a new version leaves existing runs pinned to their original graph and bundles.

Start with [hello](examples/hello.loopy.ts) for typed flags and [review](examples/review.loopy.ts) for a read-only Codex review of a local diff. The [asset sync](examples/uacode-asset-sync/README.md) and [branch sync](examples/www-uacode-sync/README.md) examples use Git worktrees, preview changes, and publish pull requests when requested.

## Run, inspect and schedule

```sh
loopy list
loopy inspect <run-id>
loopy logs <run-id> --follow
loopy stop <run-id>
loopy resume <run-id>
loopy cancel <run-id>
loopy hook <run-id> approve --payload '{"approved":true}'
loopy schedule hello --cron '0 9 * * 1-5' --tz Asia/Kolkata --input-json '{"name":"Hatim"}'
loopy schedule hello --disable
loopy schedule hello --enable
loopy schedule hello --off
```

Data commands use authenticated daemon HTTP. Only daemon control opens local SQLite.

`loopy stop <run-id>` requests a durable pause. An idle run pauses immediately. An active run reports `pausing` while admitted work finishes, then reports `paused`. The pause survives a daemon restart. `loopy resume <run-id>` continues the same run and revision. Terminal runs cannot be stopped or resumed. Cancellation requires a claimable run and still checks for unfinished executions and finally cleanup. Resume a paused run before cancelling it.

While a run is paused, existing hook signals can be recorded and wall-clock deadlines still pass. The graph evaluates resolved hooks and elapsed deadlines after resume. A daemon crash during pause may leave an outstanding receipt. Once the lease expires, the daemon parks the run and resume reconciles that receipt.

`wait` nodes persist hook registrations and optional deadlines. `sleep` nodes persist wake times. Neither requires a timer to remain alive while the run is suspended. Schedules retain their workspace and use optimistic versions; missed fires are not backfilled. A slot up to a minute late fires once; a later one is skipped and the schedule waits for its next slot. Keep the daemon running to claim queued and due work.

The dashboard shows definition source and graphs, revision-pinned runs, execution attempts, logs and schedules. Lists use bounded pages. A transaction event stream updates caches, resumes from cursors and refetches after cursor expiry or a store epoch change. Tokens stay scoped to the dashboard origin; requests omit cookies and reject redirects.

## Shell completion

`loopy completion zsh` and `loopy completion bash` print completion scripts for saved Loopy slugs (`run`, `schedule`, `runs`, `graph`) and `loopy run <slug> --<TAB>` input flags derived from the saved graph schema. Required input flags are listed before optional ones, already-provided flags are omitted, boolean inputs complete `true` and `false`, and input names that collide with CLI options (such as `--home`, `--cwd`, `--help`, `--input-json`, or `--input-file`) complete after `--`.

For zsh, add this to `~/.zshrc` after `compinit`:

```zsh
autoload -Uz compinit && compinit
eval "$(loopy completion zsh)"
```

Or save it as an autoloaded function on your `fpath`:

```zsh
mkdir -p ~/.zsh/completions
loopy completion zsh > ~/.zsh/completions/_loopy
```

Then include `fpath=(~/.zsh/completions $fpath)` before `compinit` in `~/.zshrc`.

For bash (including macOS bash 3.2 and Linux bash 4+), add this to `~/.bashrc` or `~/.bash_profile`:

```bash
eval "$(loopy completion bash)"
```

Dynamic slug and input-flag completion reads from the running local daemon over authenticated HTTP. Pressing Tab never compiles author files, executes scripts, starts a stopped daemon, or queues workflows; when the daemon is stopped, static commands and options still complete quietly.

## Execution and recovery

The host persists an execution before dispatch and fences completions by execution key and attempt. Store writes require the current owner token. Node writes, waits, retry deadlines, outcomes and event outbox entries commit atomically.

Workers claim an exclusive started receipt and publish a finished receipt atomically. A finished receipt wins during reconciliation. A confirmed-dead worker with only a started receipt becomes `uncertain`; Loopy does not repeat that attempt. An interrupted transport remains an infrastructure failure instead of becoming a retryable business error. An external side effect may have happened before interruption, so inspect uncertain results before starting replacement work.

Local activation owns its worker fibers and joins cleanup before releasing ownership. Graceful daemon stop drains active work. Ownership loss interrupts local workers.

Graph failures are outcome values. Infrastructure errors use tagged Effect error channels. Defects, interruption and cleanup failures retain their Causes where composition needs them; they are not classified by matching message text. Worker wire diagnostics are bounded and do not serialize the entire in-process Cause.

## Architecture

Public entries are `loopy` for authoring, `loopy/engine` for the reducer, `loopy/local` for local composition and `loopy/contract` for browser-safe wire schemas. There is no `loopy/runtime` entry.

```mermaid
flowchart TD
  CLI[CLI] --> Local[Local composition]
  CLI --> Compiler[Restricted compiler]
  Compiler --> SDK[Compile-only graph builder]
  Compiler --> OS[OS processes, sandbox profiles and durable files]
  Compiler --> Executor
  Compiler --> Core
  Compiler --> Contract
  SDK --> Core
  Dashboard[Dashboard] --> Contract[Effect wire schemas]
  Local --> Service[Portable service operations]
  Local --> Host[Activation and scheduling]
  Local --> Store[Atomic persistence]
  Local --> Executor[Workers and receipts]
  Local --> OS
  Host --> Engine[Pure graph reducer]
  Engine --> Core[Graph and execution contracts]
  Store --> Core
  Store --> Contract
  Store --> OS
  Executor --> Core
  Executor --> Contract
  Executor --> OS
  Service --> Core
  Service --> Contract
  Service --> HTTP[Bounded HTTP edge]
```

The implementation lives in private workspace packages. `packages/loopy` is the public distribution: its source only re-exports supported APIs, and its bin is the vendored CLI entry. The build includes compiled implementation modules, declarations and dashboard assets in the tarball, so consumers do not install private workspace packages.

| Package | Owns |
| --- | --- |
| `@loopy/core` | Graph contracts, validation and the pure engine |
| `@loopy/contract` | Browser-safe wire schemas, routes and views |
| `@loopy/sdk` | Authoring API, command descriptors and parsers |
| `@loopy/runtime` | OS, HTTP edge, host, store, executor, service and local adapters |
| `@loopy/compiler` | Restricted evaluation and executable artifact compilation |
| `@loopy/cli` | HTTP commands and daemon control |
| `loopy` | Public exports, executable and packaged assets |

Use relative extensionless imports within a package and declared workspace exports across packages. SDK stays separate from compiler because runtime needs only SDK descriptor types for type generation, while compiler uses runtime resources: os sandboxing and the executor protocol.

Arrows point from a consumer to its dependency. The runtime keeps os, http, host, store, executor, service and local as internal modules.

```mermaid
flowchart TD
  Loopy[loopy public distribution] --> CLI[cli]
  Loopy --> Runtime[runtime]
  Loopy --> SDK[sdk]
  Loopy --> Contract[contract]
  Loopy --> Core[core and engine]
  CLI --> Compiler[compiler]
  CLI --> Runtime
  CLI --> Contract
  CLI --> Core
  Compiler --> Runtime
  Compiler --> SDK
  Compiler --> Contract
  Compiler --> Core
  Runtime --> SDK
  Runtime --> Contract
  Runtime --> Core
  SDK --> Core
  Contract --> Core
  Dashboard[dashboard] --> Contract
```

The distribution build preserves module locations so worker, parser and daemon entrypoints resolve inside an installed tarball.

```mermaid
flowchart LR
  Manifests[Private package exports] --> Config[Generate TypeScript paths]
  Config --> Emit[Emit JavaScript and declarations]
  Emit --> Rewrite[Rewrite private imports and resource paths]
  Rewrite --> Assets[Build and copy dashboard]
  Assets --> Bin[Mark CLI executable]
  Bin --> Pack[Pack self-contained loopy tarball]
```

| Module | Owns |
| --- | --- |
| `core`, `contract` | Domain contracts, tagged errors and shared Effect Schema codecs |
| `engine` | Pure graph transitions, references and retry policy |
| `host` | Activation lifetime, leases, admission, scheduling and reconciliation |
| `store` | Atomic state changes, queries and transaction event delivery |
| `executor` | Worker dispatch, bounded protocol and durable receipts |
| `compiler`, `sdk` | Restricted graph construction and executable artifact production |
| `service` | Portable operations over injected persistence and registries |
| `os` | Processes, sandbox profiles, secret files, durable files and pid locks |
| `http` | Bounded request bodies and bearer comparison for every HTTP edge |
| `local`, `cli` | Registry paths, scoped daemon composition and HTTP commands |

Modules expose operations that hide their transaction, resource or protocol details. Effect factories and layers acquire resources at composition boundaries. In-memory SQLite stores, fake executors and injected clocks exercise the same contracts as production adapters. Architecture tests enforce explicit package exports, dependency direction and runtime module boundaries.

```mermaid
sequenceDiagram
  participant H as Host
  participant S as Store
  participant E as Executor
  participant R as Receipt storage
  H->>S: Claim run and load persisted node state
  H->>H: Reduce graph event
  H->>S: Commit effects and outbox with owner fence
  H->>E: Dispatch committed work and look up receipt
  E->>R: Read and reconcile receipt
  alt Finished receipt
    E-->>H: Recorded outcome as completion event
  else Started receipt
    E-->>H: Keep observing without re-execution
  else No receipt
    H->>E: Execute admitted attempt
    E->>R: Claim started receipt
    E->>E: Run owned worker
    E->>R: Publish finished receipt
    E-->>H: Outcome as completion event
  end
  H->>H: Reduce completion event
  H->>S: Commit resulting effects and outbox atomically
```

```mermaid
flowchart TD
  Turn[Claim activation] --> Reduce[Reduce persisted graph state]
  Reduce --> Persist[Commit durable effects]
  Persist --> Work{Next action}
  Work -->|Runnable| Receipt{Reconcile receipt for dispatched work}
  Receipt -->|Finished| Complete[Completion event]
  Receipt -->|Started| Observe[Wait for started receipt]
  Observe --> Receipt
  Receipt -->|None| Dispatch[Claim receipt and execute admitted attempt]
  Dispatch --> Complete
  Complete --> Reduce
  Work -->|Wait or retry deadline| Suspend[Persisted wait or retry]
  Work -->|Terminal| Finish[Persisted outcome]
  Work -->|Ownership lost| Stop[Interrupt and join local workers]
```

## Secrets and local state

```sh
loopy secrets set NPM_TOKEN
loopy secrets set NPM_TOKEN --stdin
loopy secrets list
loopy secrets remove NPM_TOKEN
```

Declare secret names in the definition. The executor reads one validated snapshot, injects only declared values and redacts them from command diagnostics. Missing secrets prevent receipt claim and execution. The secret file is plaintext with user-only permissions. Inputs, argv, explicit environment, stdin and results are persisted; keep credentials out of those fields.

Sandbox mode denies network and restricts filesystem access using platform sandbox tools. Executable bundles retain filesystem restrictions even when full mode permits network. Unsupported or failed sandbox launches do not fall back to broader permissions. Only save trusted source and executable modules.

`--home` or `LOOPY_HOME` selects the home containing registry metadata, historical graphs, captured sources, bundles, receipts, secrets and `runs.sqlite`. New saves go to the global catalog for that home. A slug belongs to its canonical source file. Use `save --replace` to transfer ownership. SQLite schema 17 upgrades schemas 13 through 16 and preserves unsupported databases. For existing catalogs and schedules, see the [catalog migration guide](packages/runtime/CATALOG-MIGRATION.md).

`loopy daemon install` installs a user service through launchd or systemd. `daemon status` reads private discovery metadata; `daemon uninstall` removes the service. Pass an absolute `--home` to select isolated state. Logs append to `<home>/logs/daemon.log`.

## Move saved workflows to another machine

The local catalog is ordinary files. `loopies/` names the current definitions, `graphs/` stores revisions, `bundles/` contains executable modules, and `sources/` holds captured source for the dashboard. To copy a catalog, finish any saves first, then run:

```sh
catalog=${LOOPY_HOME:-"$HOME/.loopy"}
backup=$(mktemp -d)
for dir in loopies graphs bundles sources; do
  if [ -d "$catalog/$dir" ]; then cp -Rp "$catalog/$dir" "$backup/"; fi
done
```

Transfer that directory privately. On the destination, point `LOOPY_HOME` at the copy and run `loopy list`. Runs there start with a fresh SQLite database. Saved bundles can execute after the author checkout goes away. Install any external programs a command calls and provide any files it expects in the run workspace. Use `loopy secrets set` to supply declared secrets on the destination.

Keep the editable TypeScript project with its helper files in source control or a separate backup. Dashboard source captures can be redacted or absent. To move schedules or suspended runs, stop the service, let its workers finish and back up the home with its file permissions, including SQLite and its sidecars, receipts and secrets. Restore the workspaces at their original paths. Start the service on one machine only.

## Development

Run `bun run check` before pushing. It builds the package and dashboard, checks lint and types, then runs every package, app and `examples/_tests_` test root. Tests use temporary homes, explicit registry markers and injected dependencies.

After changing the core or runtime, also run `bun run acceptance:local`. This executes checked-in loopies through the real CLI and an isolated daemon, verifies their results, and retains evidence under `.loopy/acceptance`. It is a separate acceptance run, not part of `bun test`. See [the local acceptance suite](packages/loopy/_tests_/acceptance/README.md) for cases, reports and coverage limits.

See [AGENTS.md](AGENTS.md) for module ownership and [the runtime README](packages/runtime/README.md#retained-data) for retained SQLite upgrade rules.

For dashboard work, `bun run --cwd apps/dashboard demo` seeds a throwaway daemon and prints its port. Then run `LOOPY_API_ORIGIN=http://127.0.0.1:<port> bun run --cwd apps/dashboard dev`, which proxies `/api` to that daemon. Root `scripts/` contains only build and global-install orchestration.

Run `bun run acceptance:package` to build and install a tarball into an isolated temporary consumer, typecheck the public exports, and run the packaged compiler, parser and execution worker. It also checks dashboard assets and CLI daemon autostart. It uses package-registry installation, never a global install.

## Named localhost

With Vercel Portless installed, run `portless proxy start --unprivileged` and
`portless alias loopy 4310` once. Start the dashboard with `loopy ui` and
open [http://loopy.localhost](http://loopy.localhost). Paste the address printed by `loopy ui` into the dashboard to authenticate this browser tab.

## Exporting definitions from a prior local cloud stack

If you saved workflow definitions in the removed local cloud prototype (`.loopy/cloud/wrangler`) and no longer have their original source files on disk, export them before switching away from the prior commit (for example `473dc9b6`).

1. On the prior revision, start the local cloud stack with `bun run cloud:start` so the workspace Worker serves `http://127.0.0.1:14870`.
2. Export each workspace listed in `.loopy/cloud/local.json` (`principals[].workspace` and `principals[].token`) over the authenticated Worker API:

```sh
bun -e '
  import { mkdir, writeFile } from "node:fs/promises";
  import { join } from "node:path";

  const api = "http://127.0.0.1:14870";
  const outDir = "cloud-export";
  const { principals } = await Bun.file(".loopy/cloud/local.json").json();

  for (const { workspace, token } of principals) {
    const headers = { Authorization: `Bearer ${token}` };
    const get = async (path: string) => {
      const res = await fetch(`${api}${path}`, { headers });
      if (!res.ok) throw new Error(`${path} returned ${res.status}`);
      return res.json();
    };
    const loopies = await get("/api/loopies");
    const schedules = await get("/api/schedules");
    const wsDir = join(outDir, workspace);
    await mkdir(wsDir, { recursive: true });
    await writeFile(join(wsDir, "loopies.json"), JSON.stringify(loopies, null, 2));
    await writeFile(join(wsDir, "schedules.json"), JSON.stringify(schedules, null, 2));
    for (const loopy of loopies) {
      const slug = encodeURIComponent(loopy.slug);
      const slugDir = join(wsDir, loopy.slug);
      await mkdir(slugDir, { recursive: true });
      const graph = await get(`/api/loopies/${slug}/graph`);
      const source = await get(`/api/loopies/${slug}/source`);
      await writeFile(join(slugDir, "graph.json"), JSON.stringify(graph, null, 2));
      await writeFile(join(slugDir, "source.json"), JSON.stringify(source, null, 2));
      if (source.status === "available") {
        for (const file of source.files) {
          await writeFile(join(slugDir, file.path), file.content);
        }
      }
    }
  }
'
```

3. Stop `cloud:start`, switch to this revision, and save the recovered `.loopy.ts` entry files into your local daemon with `loopy save <file>`. Check `schedules.json` to recreate any active schedules with `loopy schedule`.
