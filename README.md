# Loopy

Loopy runs TypeScript workflows on your machine. Save a workflow once and run it by name from any directory. Each run pins its compiled graph and modules. A local daemon records progress in SQLite and reconciles execution receipts after a restart.

The 0.x series is alpha. Get the installable tarball from [GitHub Releases](https://github.com/hatim-s/loopy/releases). The CLI and daemon must run the same version.

## Try it

From this checkout, install the CLI and save the included hello workflow. You need Bun 1.4 or newer. Linux also needs bubblewrap.

```sh
bun install --frozen-lockfile
bun run install:global
loopy save examples/hello.loopy.ts
```

From any directory, run the saved workflow and inspect its result in the local dashboard.

```sh
loopy run hello --name Ada --enthusiastic true
loopy runs hello
loopy ui
```

`run` returns a run ID as soon as the daemon accepts the work. Use `loopy run hello --name Ada --wait` to print the finished run, or add `--output-only` for the complete JSON result. Waiting exits nonzero on failure or cancellation. The current directory is the execution workspace. Pass `--cwd /path/to/project` to select another one.

The first save or run starts the daemon if needed and logs it to `<home>/logs/daemon.log`. `loopy --version` prints the installed version. The daemon publishes its version, and data commands refuse a daemon from another version until you run `loopy daemon restart`. Daemon control commands work across versions. For an always-on machine, `loopy daemon install` registers it with launchd or systemd. A supervised caller can pass `loopy --require-daemon run …` to fail if the service is offline. The [agent skill](skills/using-loopy/SKILL.md) covers authoring, handoff and recovery.

To author a workflow in another TypeScript project, run the `bun add` command the installer prints. Definitions import `@hatimcodes/loopy`, the npm name of the package that installs the `loopy` command. A minimal definition looks like this.

```ts
import { format, log, loopy } from "@hatimcodes/loopy";

export default loopy("greet", {
  input: { name: "string" },
  run: ({ input }) => {
    const greeting = format("Hello, {name}!", { name: input.get("name") });
    log(greeting);
    return { greeting };
  },
});
```

Enable [shell completion](#shell-completion) to discover a saved workflow's input flags. To upgrade an existing installation, start with the [catalog migration guide](packages/runtime/CATALOG-MIGRATION.md).

## Author graphs

The `run` callback builds a graph during compilation. SDK calls return references to future values. Use `branch`, `switch_`, `map`, `parallel`, `rescue` and `finally_` to construct control flow. Use `code` for separately bundled executable modules and `sh`, `git`, `fs`, `text`, `net` or `archive` for command nodes. The compiler restricts author syntax and evaluates a snapshot; the daemon does not import the author definition.

Input records support `string`, `number`, `boolean` and `json`, plus the arrays `string[]`, `number[]`, `boolean[]` and `json[]`. Suffix an optional field name with `?`. Named CLI flags coerce numbers and booleans and read `json` and array fields as JSON text, for example `--tags '["docs","beta"]'`. You can also pass the whole input as JSON:

```sh
loopy run hello --input-json '{"name":"Ada"}'
loopy run hello --input-file input.json
```

Choose one input source. Use `--key=value` for dash-prefixed values or `-- --key value` for input names that collide with command options.

Besides `input` and `run`, a definition may set `description`, `mode`, `secrets`, `schedule`, `scope` and `inputValidation`. Sandbox mode is the default. A `schedule` in the definition is only a default. Nothing fires until you run `loopy schedule <slug>` in the workspace where the job should run, which uses the declared cron and time zone unless you pass others. Without `inputValidation`, a run rejects input keys the record does not declare. Set `inputValidation: { unknownKeys: "strip", minItems: { tags: 1 } }` to drop extra keys instead (`"passthrough"` keeps them) and to require a minimum length for an array field. `scope` (`"project"` or `"global"`) stays in the graph metadata for older catalogs. Every save goes to the home's one catalog either way, so a saved slug runs from any directory. Saving a new version leaves existing runs pinned to their original graph and bundles.

Every step gets 3 attempts by default. Loopy retries a step after an execution failure such as a timeout, with backoff that starts at one second and caps at a minute. A command that exits nonzero fails without a retry unless you set `retry: { retryOnExit: true }`. A step that timed out may have finished its side effect, so set `retry: { attempts: 1 }` on writes that are unsafe to repeat, such as a push, a deploy or a sent message. Set `timeout: "10m"` on slow steps.

Loopy retries, times and shows whole steps, so give each network call, command and write its own step, and use `map` for work per item. `loopy save` and `loopy graph <file>` end with a notice on stderr when one `code` module does several of these, or when one script file does all of a loopy's work. The notice never blocks a save.

To call another CLI with typed flags, generate a command module from its help output with `loopy types <cli> [subcommand...] --out <file.ts>`, for example `loopy types codex exec --out codex.ts`. The file exports a `defineCommand` descriptor. Import it into a definition and call it as a step, as [review](examples/review.loopy.ts) does with [codex.ts](examples/codex.ts). Pass `--name` to choose the exported identifier. Edit the generated file when the help output misses a flag.

To try a change without touching your saved workflows and runs, pass `--home <dir>` or set `LOOPY_HOME` to a throwaway directory. Each home has its own daemon, catalog, secrets and SQLite database.

Start with [hello](examples/hello.loopy.ts) for typed flags and [review](examples/review.loopy.ts) for a read-only Codex review of unstaged changes to tracked files.

### A bounded agent loop

[The catalog agent](examples/agent.loopy.ts) asks a local model to choose a catalog lookup or give an answer. Each model request and lookup runs as a separate step. The model can select a key in a fixed table. Its output never becomes a command.

Run this example from the repository with a local OpenAI-compatible chat completions server that supports JSON responses. Supply its port and the name of a loaded model. The example uses full mode for loopback HTTP. The question, observations and answer are stored with the run.

```sh
loopy save examples/agent.loopy.ts
loopy run catalog-agent --model local-model --port 1234 --question "What do a pencil and an eraser cost together?" --wait --output-only
```

`repeatUntil(initial, { maxTurns, step })` builds a branch for each possible turn. The first step receives the initial reference. Each step returns a value reference and a `done` predicate. A true predicate returns the value. Otherwise the next step receives it. The run fails if the final predicate is false. The limit is 1 to 16 turns because each turn adds nodes to the saved graph. Keep the value small because Loopy persists each turn's input and output.

## Run, inspect and schedule

```sh
loopy list --summary
loopy runs hello --summary --limit 5
loopy inspect <run-id>
loopy inspect <run-id> --wait --result
loopy logs <run-id> --tail 20 --follow
loopy stop <run-id>
loopy resume <run-id>
loopy cancel <run-id>
loopy hook <run-id> approve --payload '{"approved":true}'
loopy schedule hello --cron '0 9 * * 1-5' --tz Asia/Kolkata --input-json '{"name":"Ada"}'
loopy schedules
loopy schedules --all
loopy schedule hello --disable
loopy schedule hello --enable
loopy schedule hello --off
```

Data commands use authenticated daemon HTTP. Only daemon control opens local SQLite. JSON output is indented in a terminal and compact when piped or redirected.

For scripts and agents, `loopy save <file> --summary` prints just the slug and revision. `loopy list --summary` skips input schemas, schedules and run history. `loopy runs [slug] --summary` prints each run's ID, slug, workspace, status and last update. Use `--limit` to request 1 to 200 recent runs.

`logs --follow` prints one JSON record per line, including command stdout and stderr as the worker receives them. Code and parser steps can send structured logs on stderr. Bundle stdout carries the result. A program that buffers its own output must flush it. Loopy can hold a possible secret prefix until enough text arrives to redact it safely. Use `--after 42` to resume after log sequence 42 and `--tail 20` to start with the last 20 matching records. The tail limit accepts 1 to 200 and applies only to the initial read. A follower continues in order across reconnects.

Use `inspect` to check the status and pinned revision. Pass `--wait` to attach to an existing run until it finishes. Add `--result` for the run ID, slug, revision, workspace, status and complete output or error without inputs or node history. A successful inspection can describe a failed or cancelled run. Read `run.status` before using the result.

If a wait loses contact, inspect the existing run before starting another. A true `hasUncertainExecutions` means a worker left a started receipt without a known completion. This covers nested steps even if a rescue returned success. Verify any external effects before retrying or removing the workspace.

`loopy stop <run-id>` requests a durable pause. An idle run pauses immediately. An active run reports `pausing` while admitted work finishes, then reports `paused`. The pause survives a daemon restart. `loopy resume <run-id>` continues the same run and revision. Terminal runs cannot be stopped or resumed.

`loopy cancel <run-id>` cancels any unfinished run. A run that never started ends `cancelled` at once. Any other run reports `cancelling` while the daemon stops it: each running step gets SIGTERM, then SIGKILL after 5 seconds, `finally` cleanup runs, and the run ends `cancelled`. A step stopped while running is recorded as `uncertain` and is never retried, because it may already have had side effects, and `hasUncertainExecutions` becomes true. A step that finishes before the signal reaches it keeps its result, and no later step starts. Pass `--wait` to follow the run to the end; it exits nonzero unless the run ends `cancelled`. A step left running by a daemon that crashed is reconciled first and not signalled, since its PID may have been reused.

While a run is paused, existing hook signals can be recorded and wall-clock deadlines still pass. The graph evaluates resolved hooks and elapsed deadlines after resume. A daemon crash during pause may leave an outstanding receipt. Once the lease expires, the daemon parks the run and resume reconciles that receipt.

`wait` nodes persist hook registrations and optional deadlines. `sleep` nodes persist wake times. Neither requires a timer to remain alive while the run is suspended.

The daemon schedules work while it is running. A schedule belongs to a workspace and a saved source. Each fire uses the current revision from that source. A slot up to a minute late fires once. Older slots are skipped. Run `loopy schedules` in the workspace or `loopy schedules --all` for next slots and failures across the home. If ownership changes or the input no longer fits the graph, inspect the failure and save the corrected schedule. Disable any other scheduler for that job before switching it over.

The dashboard shows definition source and graphs, revision-pinned runs, execution attempts, logs and schedules. Lists use bounded pages. A transaction event stream updates caches, resumes from cursors and refetches after cursor expiry or a store epoch change. Tokens stay scoped to the dashboard origin; requests omit cookies and reject redirects.

The URL `loopy ui` prints carries a bearer token after `#token=`. Treat it like a password. Each daemon start issues a new token, so run `loopy ui` again after a restart. Each browser tab keeps its token in session storage, so open new tabs from that address. A tab opened from a copied dashboard link has no token and asks for the address again.

## Shell completion

`loopy completion zsh` and `loopy completion bash` print completion scripts for saved Loopy slugs (`run`, `schedule`, `runs`, `graph`) and `loopy run <slug> --<TAB>` input flags derived from the saved graph schema. Required input flags are listed before optional ones, already-provided flags are omitted, boolean inputs complete `true` and `false`, and input names that collide with CLI options (such as `--home`, `--cwd`, `--help`, `--input-json`, or `--input-file`) complete after `--`.

For zsh, add this to `~/.zshrc` after your shell initializes completion with `compinit`.

```zsh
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

During a run the daemon can reuse a trusted worker for up to 16 concurrent attempts and 64 attempts in total. Each command or code module still runs in a separate process with its own input, environment, deadline, logs and cancellation signal. Workers never cross runs. They exit after 250 ms without work or when the run finishes, pauses or suspends.

Workers claim an exclusive started receipt and publish a finished receipt atomically. A finished receipt wins during reconciliation. If a shared worker dies, every attempt it started without a finished receipt becomes `uncertain`. Loopy never repeats those attempts. An interrupted transport remains an infrastructure failure instead of becoming a retryable business error. An external side effect may have happened before interruption, so inspect uncertain results before starting replacement work.

A new owner reconstructs the run from SQLite. Between commits the same owner can reuse the previous node records unless a hook could have changed them. A pause or cancellation that races a commit blocks new dispatches.

Ownership loss interrupts local workers. A daemon stop removes discovery first, dispatches nothing new and gives running steps 30 seconds to finish. It then interrupts the rest and releases every lease, so the next daemon reclaims those runs and marks the interrupted attempts `uncertain`. At startup the daemon pins a copy of the packaged worker under `<home>/workers`. Reinstalling Loopy leaves running daemons on their original worker. Source checkouts bundle the worker at startup.

Graph failures are outcome values. Infrastructure errors use tagged Effect error channels. Defects, interruption and cleanup failures retain their Causes where composition needs them; they are not classified by matching message text. Worker wire diagnostics are bounded and do not serialize the entire in-process Cause.

## Architecture

Public entries are `@hatimcodes/loopy` for authoring, `@hatimcodes/loopy/engine` for the reducer, `@hatimcodes/loopy/local` for local composition and `@hatimcodes/loopy/contract` for browser-safe wire schemas. There is no `@hatimcodes/loopy/runtime` entry.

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
| `@hatimcodes/loopy` | Public exports, executable and packaged assets |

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
loopy secret add openai-personal
loopy secret set openai-personal --stdin
loopy secret delete openai-personal
loopy secret import /private/path/service.env
loopy secret list
loopy secret status
```

Store a key once and every loopy you save on the machine can bind to it. `add` refuses a name that is already stored. `set` stores or replaces, so use it to rotate a value. Both read the value from a hidden prompt or from `--stdin`. `list` prints names only. `status` reports the backend and last file update. Replace expired cookies manually.

A definition declares the secrets it needs, and every step reads them from its environment. A map binds each environment variable to a stored name. A list is shorthand for variables that share the stored name.

```ts
secrets: { OPENAI_API_KEY: "openai-personal", GITHUB_TOKEN: "github-personal" }
secrets: ["NPM_TOKEN", "SESSION_COOKIE"]
```

A code module reads `process.env.OPENAI_API_KEY`. A program that `sh` starts inherits the variable, but no shell expands `$OPENAI_API_KEY` inside its arguments. Use a code module or `sh(["sh", "-c", "..."])` when the value belongs in a header. Two loopies can bind the same variable to different stored keys.

`import` accepts a regular UTF-8 file up to 1 MiB with one `NAME=value` per line. An optional `export` prefix and single or double quotes are supported. Quote values containing `#`. There is no expansion or shell execution. A duplicate name, an invalid value or a conflict rejects the whole import. Use `--replace` to update existing names. Protect the input file separately.

The daemon encrypts `secrets.json` with AES-256-GCM. A random key per canonical Loopy home lives in macOS Keychain or Linux Secret Service. The default home is `~/.loopy`, so its vault serves every workspace, and a run with another `--home` or `LOOPY_HOME` does not see it. Run the daemon in a user session with access to that keyring. A normal read or write migrates a legacy plaintext file after verifying that the key can be retrieved. A missing key or failed authentication blocks access. Loopy keeps the existing file intact.

Only declared vault entries reach an attempt. `loopy run` refuses to start while a declared secret is missing and names it. A scheduled fire with a missing secret records a schedule failure and retries, so setting the secret resumes the schedule. A secret removed during a run fails the next step that needs it, without a retry. Previously finished receipts can replay without the old key or value. Loopy masks declared values in captured output, but transformed values and external files can still leak information. Inputs, arguments, explicit environment, stdin and results can be persisted. Keep credentials out of those fields. External programs may read their own configuration or `.env` files.

Sandbox mode denies network and restricts filesystem access using platform sandbox tools. Executable bundles retain filesystem restrictions even when full mode permits network. Unsupported or failed sandbox launches do not fall back to broader permissions. Only save trusted source and executable modules.

Full mode drops those limits for commands. A full-mode command inherits the daemon's whole environment and can read and write the whole filesystem except the Loopy home. Loopy redacts only declared secrets, so tokens and credentials the daemon inherited from its environment or that sit in files such as `~/.npmrc` reach the command unmasked.

Sandbox mode protects your home directory and the network. It does not protect the workspace, which a command can write. A sandboxed step can leave Git hooks, a `bunfig.toml` preload or similar files in the workspace, and those run later outside the sandbox when you or another tool use the checkout. Run untrusted workflows in a disposable workspace and review changes before you run other tools there. Loopy refuses a workspace inside the Loopy home in every mode. Sandbox mode also refuses your home directory and any directory that contains it.

`--home` or `LOOPY_HOME` selects the home containing registry metadata, historical graphs, captured sources, bundles, receipts, secrets and `runs.sqlite`. New saves go to the global catalog for that home. A slug belongs to its canonical source file. Use `save --replace` to transfer ownership. SQLite schema 17 upgrades schemas 13 through 16 and preserves unsupported databases. For existing catalogs and schedules, see the [catalog migration guide](packages/runtime/CATALOG-MIGRATION.md).

`loopy daemon install` installs a user service through launchd or systemd. `daemon status` reads private discovery metadata; `daemon uninstall` removes the service. `daemon stop` stops the daemon serving the home, including a service's daemon, which stays stopped until `daemon restart` or the next login. `daemon restart` stops it and starts the service, or autostarts a daemon when no service is installed. Pass an absolute `--home` to select isolated state. Logs append to `<home>/logs/daemon.log`. Install first stops a daemon already serving that home, such as one the CLI started, once it answers with its discovery token. It then waits until the service's daemon publishes discovery.

## Run on your own server

Install Loopy and bubblewrap on the Linux machine that will execute workflows. From an SSH session on that machine, run `loopy daemon install --port 4310`, then save and run workflows with the same CLI. The daemon uses that account's Loopy home and workspaces.

Check these before you rely on the server:

- Sandbox mode needs bubblewrap to create unprivileged user namespaces. Ubuntu 23.10 and later restrict them through AppArmor (`kernel.apparmor_restrict_unprivileged_userns`), so bubblewrap may fail until an AppArmor profile allows it. Test with `bwrap --unshare-all --ro-bind / / -- /bin/true`.
- `loopy daemon install` registers a systemd user service. Run `loginctl enable-linger $USER` so it keeps running after you log out and starts at boot.
- Secrets need a Secret Service keyring, such as GNOME Keyring, running and unlocked in that user session. A plain SSH login usually has none.

To open its dashboard from your laptop, forward the loopback port.

```sh
ssh -L 4310:127.0.0.1:4310 user@server
loopy ui
```

Run `loopy ui` in that SSH session and open the printed URL in your local browser.

## Move saved workflows to another machine

The local catalog is ordinary files. `loopies/` names the current definitions, `graphs/` stores revisions, `bundles/` contains executable modules, and `sources/` holds captured source for the dashboard. To copy a catalog, finish any saves first, then run:

```sh
catalog=${LOOPY_HOME:-"$HOME/.loopy"}
backup=$(mktemp -d)
for dir in loopies graphs bundles sources; do
  if [ -d "$catalog/$dir" ]; then cp -Rp "$catalog/$dir" "$backup/"; fi
done
```

Transfer that directory privately. On the destination, point `LOOPY_HOME` at the copy and run `loopy list`. Runs there start with a fresh SQLite database. Saved bundles can execute after the author checkout goes away. Install any external programs a command calls and provide any files it expects in the run workspace. Use `loopy secret add` to supply declared secrets on the destination.

Keep the editable TypeScript project with its helper files in source control or a separate backup. Dashboard source captures can be redacted or absent. To move schedules or suspended runs, stop the service, let its workers finish and back up the home with its file permissions, including SQLite and its sidecars, receipts and secrets. Restore the workspaces at their original paths. Start the service on one machine only.

An encrypted vault requires both the original canonical home path and its original OS keyring entry. Back up the keyring separately using the platform's secure backup facilities. For a new home, restore the catalog and provision the secrets again. Older plaintext-only releases cannot read an encrypted vault.

## Development

Run `bun run check` before pushing. It builds the package and dashboard, checks lint and types, then runs every package and app test root. Tests use temporary homes, explicit registry markers and injected dependencies.

After changing the core or runtime, also run `bun run acceptance:local`. This executes checked-in loopies through the real CLI and an isolated daemon, verifies their results, and retains evidence under `.loopy/acceptance`. It is a separate acceptance run, not part of `bun test`. See [the local acceptance suite](packages/loopy/_tests_/acceptance/README.md) for cases, reports and coverage limits.

See [AGENTS.md](AGENTS.md) for module ownership and [the runtime README](packages/runtime/README.md#retained-data) for retained SQLite upgrade rules.

For dashboard work, `bun run --cwd apps/dashboard demo` seeds a throwaway daemon and prints its port. Then run `LOOPY_API_ORIGIN=http://127.0.0.1:<port> bun run --cwd apps/dashboard dev`, which proxies `/api` to that daemon. Root `scripts/` contains only build and global-install orchestration.

Run `bun run acceptance:package` to build and install a tarball into an isolated temporary consumer, typecheck the public exports, and run the packaged compiler, parser and execution worker. It also checks dashboard assets and CLI daemon autostart. It uses package-registry installation, never a global install.

## Named localhost

With Vercel Portless installed, run `portless proxy start --unprivileged` and
`portless alias loopy 4310` once. Start the dashboard with `loopy ui` and
open [http://loopy.localhost](http://loopy.localhost). Paste the address printed by `loopy ui` into the dashboard to authenticate this browser tab.

## Migrate a local cloud prototype

Stop the old stack and keep a copy of its local persistence directory. The [offline migration tool](tools/migration/) reads that copy and exports each workspace's saved definitions, compiled bundles and schedule settings to a separate directory. The new local daemon can use the compiled definitions even when the author source is missing. Retain the original snapshot for historical runs and receipts.
