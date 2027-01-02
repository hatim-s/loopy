---
name: using-loopy
description: Author, save, run, schedule or troubleshoot local Loopy scripts. Use for Loopy work and local runners that explicitly choose Loopy. Preserve each project's choice of runner and existing approval gates.
---

# Using Loopy

## Choose a script

Run `loopy list --summary` and `loopy graph <slug>` to check for a saved match and read its input schema. Slugs are global within one Loopy home. The workspace is the caller's directory unless you pass `--cwd`. Verify the checkout before running a command there. A saved command can use files that change in the workspace.

## Split the work into steps

A step is what Loopy retries, times and shows. It can't see inside one. List the operations first, then give each of these its own step:

- a network call or CLI command: `sh`, `git`, `fs`, `net`
- a write, push or message, with `retry: { attempts: 1 }` unless replay is safe
- work per item: `map`, with `onError: "collect"` if one bad item must not stop the rest
- a delay or a person's decision: `sleep` or `wait`

Use `code` for the pure part between them, with at most one write. If a module has its own retry loop, sleep, worker pool or resume file, replace it with steps. When a script already exists, port its operations. Don't wrap the script. One `code` step is right when the whole job is one computation.

A command that exits nonzero is not retried by default. Set `retryOnExit: true` on reads such as `curl -f`.

`loopy save` and `loopy graph <file>` end with a notice when one step hides several actions. Split that step before you run the loopy.

## Author and update

Keep the editable `*.loopy.ts` definition beside its project. Pick a stable, project-specific slug and label each step by its observable effect. Start in sandbox mode. Use full mode only for trusted work that needs the extra access.

```ts
import { loopy, sh } from "@hatimcodes/loopy";

export default loopy("project-greeting", {
  input: { name: "string" },
  run: ({ input }) => {
    const greeting = sh(["printf", "Hello, %s!", input.get("name")], { label: "greet" });
    return { text: greeting.get("stdout") };
  },
});
```

The callback builds a graph. Use `input.get("name")` for a future value, `branch` for decisions and `code` for a separately bundled module. Pass command arguments as an array. Set `timeout` on slow steps, for example `timeout: "10m"`. Every step gets 3 attempts by default, so set `retry: { attempts: 1 }` on writes unless replay is safe. Keep secrets out of source, inputs, flags, stdin, results and log messages. Declare them in `secrets` and use the daemon's vault.

For an API key, run `loopy secret list` to see the stored names. Bind each environment variable to a stored name with `secrets: { OPENAI_API_KEY: "openai-personal" }`, or use `secrets: ["OPENAI_API_KEY"]` when both names match. A `code` module reads `process.env.OPENAI_API_KEY`. A command inherits the variable, but `$OPENAI_API_KEY` in an argument array is not expanded, so send it from a `code` module or an `sh -c` step. If a key is not stored, ask the user to run `loopy secret add <name>` in their own terminal, where the prompt hides the value. Do not ask for the value in chat or write it to a `.env` file.

Compile with `loopy graph path/to/script.loopy.ts --format text`. Test a change with isolated state and a harmless input before saving from its canonical file. For isolated state, pass `--home <tmp dir>` to every command or set `LOOPY_HOME`, so the test gets its own daemon, catalog and runs. Check the side effects and returned artifact. Use `loopy save --replace` only for an intentional transfer of slug ownership.

## Execute and reconcile

```sh
loopy save project-greeting.loopy.ts --summary
loopy run project-greeting --name Ada --wait
loopy runs project-greeting --summary --limit 5
```

- Use `--wait` to get a terminal run record. Failure or cancellation exits nonzero. Add `--output-only` for complete JSON output when the caller only needs the result. A plain `run` returns an admission record.
- For concurrent observation, capture the ID at admission and use `loopy logs <id> --tail 20 --follow`. To resume, pass `--after <seq>` with the last log sequence you read. Attach with `loopy inspect <id> --wait --result` for the complete result. Check `run.status` and `hasUncertainExecutions`. A successful inspection can describe a failed run. Record ID, revision, workspace, outcome and artifact evidence.
- To stop a run, use `loopy cancel <id> --wait`. Running steps are killed, `finally` cleanup runs, and a step stopped mid-run is recorded `uncertain` and never retried. Check its side effects before running it again.
- If contact is lost, recover by ID or locate the original run with `loopy runs <slug> --summary`. Reconcile remote effects before resubmitting. A true `hasUncertainExecutions` in the snapshot means an execution lost its completion receipt, even if a rescue returned success. Keep the workspace and verify what happened.
- For a bounded agent loop, keep the decision and approval in the agent. Pass the next step only validated inputs. Stop at verified success, missing authority, an uncertain write, or the agreed attempt or time limit. Save the run IDs with the loop receipt.
- After upgrading Loopy, data commands refuse the older daemon with `Run loopy daemon restart.` Restart it only when interrupting its running steps is acceptable. A stop waits 30 seconds for running steps, then interrupts them, and the snapshot of an interrupted run reports `hasUncertainExecutions`.
- For authorized recurring work, use `loopy schedule <slug> --cron '<expr>' --tz <zone> --input-json '<json>'` in the intended workspace. Check the next slot and failures with `loopy schedules --all`. Confirm there is only one scheduler for the job. A supervised runner can pass `--require-daemon` to prevent autostart.
