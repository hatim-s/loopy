import { expect, test } from "bun:test";
import { existsSync, mkdirSync, rmdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { decodeBoundary, nodeIdSchema } from "@loopy/contract";
import { daemonServiceFile, Registry, readDaemonFile } from "@loopy/runtime/local";
import { Effect, Schema } from "effect";
import { fixture } from "../../compiler/_tests_/fixtures/project";
import { newRun } from "../../core/_tests_/fixtures/run";
import { compiledBody } from "../../runtime/_tests_/fixtures/compiled";
import { object } from "../../runtime/_tests_/fixtures/project";
import { startTestDaemon } from "../../runtime/_tests_/fixtures/server";
import { onCleanup } from "../../runtime/_tests_/fixtures/test-scope";
import { bounded, waitForExit } from "../../runtime/_tests_/fixtures/wait";
import { cli, spawnCli } from "./fixtures/cli";

async function graphFixture(name = "compiled") {
  const f = fixture(name, "run: () => null");
  writeFileSync(
    f.file,
    `import { loopy, log } from "@hatimcodes/loopy"; export default loopy(${JSON.stringify(name)}, { input: {count: "number"}, run: ({input}) => {log("ready"); return input.get("count");}});`,
  );
  const { store } = await startTestDaemon(f);

  return { ...f, store };
}

test("save posts a compiled graph and graph prints the same redacted view by file and name", async () => {
  const f = await graphFixture();
  const saved = await cli(f, "save", f.file);
  expect(saved.code).toBe(0);
  expect(saved.stderr).toMatch(
    /^Saved compiled \(revision [0-9a-f]{8}\)\. Run it with: loopy run compiled --count <number> --wait\n$/,
  );
  const view = object(saved.stdout);
  expect(view.name).toBe("compiled");
  expect(object((await cli(f, "graph", "compiled")).stdout)).toEqual(view);
  expect(object((await cli(f, "graph", f.file)).stdout)).toEqual(view);
  const text = await cli(f, "graph", "compiled", "--format", "text");
  expect(text.code).toBe(0);
  expect(text.stdout).toContain("0:log log [next -> 1:join]");
});

test("save and graph end with a notice when one step hides several actions, and still succeed", async () => {
  const f = await graphFixture("bundled");
  writeFileSync(
    join(f.cwd, "publish.ts"),
    `export default async () => { for (const id of [1, 2]) { await fetch("https://a.test/" + id); } await Bun.write("a", "b"); return null; };`,
  );
  writeFileSync(
    f.file,
    `import { code, loopy } from "@hatimcodes/loopy"; export default loopy("bundled", { input: {}, run: () => code("publish", { in: {}, out: { kind: "value", type: "json" }, module: "./publish.ts" }) });`,
  );

  const notice =
    'Step "publish" hides several actions: network call in a loop (publish.ts:1), file write (publish.ts:1). Loopy retries and shows them as one. Give each its own step. Use map() for work per item.\n';

  const [saved, printed] = await Promise.all([
    cli(f, "save", f.file),
    cli(f, "graph", f.file, "--format", "text"),
  ]);

  expect(saved.code).toBe(0);
  expect(object(saved.stdout).name).toBe("bundled");
  expect(saved.stderr).toMatch(/^Saved bundled /);
  expect(saved.stderr.endsWith(`\n${notice}`)).toBe(true);
  expect(printed).toMatchObject({ code: 0, stderr: notice });
  expect(printed.stdout).not.toContain("hides");
});

test("graph text names each control arm and the node it enters", async () => {
  const f = fixture("arms", "run: () => null");
  writeFileSync(
    f.file,
    `import { branch, eq, loopy, map, switch_ } from "@hatimcodes/loopy";
export default loopy("arms", {
  input: { kind: "string", items: "string[]" },
  run: ({ input }) => {
    branch(eq(input.get("kind"), "a"), { yes: () => 1, no: () => 2 });
    switch_(input.get("kind"), { a: () => 1, default: () => 2 });
    return map(input.get("items"), (item) => item, { onError: "fail" });
  },
});`,
  );
  const result = await cli(f, "graph", f.file, "--format", "text");
  expect(result).toMatchObject({ code: 0, stderr: "" });
  const view = object((await cli(f, "graph", f.file)).stdout);

  const nodes = Schema.decodeUnknownSync(
    Schema.Array(Schema.Struct({ id: Schema.String, kind: Schema.String })),
  )(view.nodes);

  const id = (kind: string) => nodes.find((node) => node.kind === kind)?.id;

  const line = (kind: string) =>
    result.stdout.split("\n").find((text) => text.trim().startsWith(`${id(kind)} ${kind}`));

  expect(line("branch")).toMatch(/arm yes -> \S+, arm no -> \S+\]$/);
  expect(line("switch")).toMatch(/arm a -> \S+, arm default -> \S+\]$/);
  expect(line("map")).toMatch(/arm each -> \S+\]$/);
});

test("HTTP commands queue schema-validated graph runs and pin the saved revision", async () => {
  const f = await graphFixture();
  expect((await cli(f, "save", f.file)).code).toBe(0);
  expect((await cli(f, "run", "compiled", "--count", "bad")).code).toBe(1);
  expect(JSON.parse((await cli(f, "runs")).stdout)).toEqual([]);
  const queued = await cli(f, "run", "compiled", "--count", "2");
  expect(queued).toMatchObject({ code: 0, stderr: "" });
  const run = object(queued.stdout);
  expect(run).toMatchObject({ status: "queued", input: { count: 2 } });
  expect(await runGraph(f.home, String(run.id))).toMatchObject({
    revision: (await registryEntry(f.home, "compiled")).revision,
  });
  expect(object((await cli(f, "inspect", String(run.id))).stdout).run).toMatchObject({
    id: run.id,
  });
  expect(object((await cli(f, "cancel", String(run.id))).stdout)).toMatchObject({
    status: "cancelled",
  });
});

test("nested CLI commands use the selected home even when an ancestor catalog has the same slug", async () => {
  const f = await graphFixture();
  const saved = await cli(f, "save", f.file);
  expect(saved.code).toBe(0);
  const foreign = await Effect.runPromise(Registry.make(join(f.cwd, ".loopy")));
  await Effect.runPromise(
    foreign.save(
      await compiledBody("compiled", join(f.cwd, "foreign.ts"), { description: "Foreign owner" }),
    ),
  );
  await Effect.runPromise(
    foreign.save(await compiledBody("foreign-only", join(f.cwd, "foreign.ts"))),
  );

  const caller = join(f.cwd, "caller", "nested");
  mkdirSync(caller, { recursive: true });
  const other = join(caller, "other.ts");
  writeFileSync(
    other,
    (await Bun.file(f.file).text()).replace("input:", 'description: "Replacement", input:'),
  );
  const nested = { ...f, cwd: caller };

  const listed = await cli(nested, "list");
  expect(listed.code).toBe(0);
  expect(JSON.parse(listed.stdout)).toMatchObject([
    { slug: "compiled", scope: "global", workspace: caller, description: null },
  ]);
  expect(object((await cli(nested, "graph", "compiled")).stdout)).toEqual(object(saved.stdout));
  expect(await cli(nested, "graph", "foreign-only")).toMatchObject({
    code: 1,
    stderr: expect.stringContaining("No saved loopy 'foreign-only'"),
  });

  expect(await cli(nested, "save", other)).toMatchObject({
    code: 1,
    stderr: expect.stringContaining("belongs to another source"),
  });
  const replacement = await cli(nested, "save", other, "--replace");
  expect(replacement.code).toBe(0);
  expect(object((await cli(f, "graph", "compiled")).stdout)).toEqual(object(replacement.stdout));
  expect(object((await cli(nested, "graph", "compiled")).stdout)).toEqual(
    object(replacement.stdout),
  );
  const entry = await registryEntry(f.home, "compiled");
  expect(entry.source).toBe(other);
  expect(await Effect.runPromise(foreign.get("compiled"))).toMatchObject({
    source: join(f.cwd, "foreign.ts"),
  });
  const ran = await cli(f, "--cwd", caller, "run", "compiled", "--count", "2");
  expect(ran.code).toBe(0);
  const run = object(ran.stdout);
  expect(run.workspace).toBe(caller);
  expect(await runGraph(f.home, String(run.id))).toMatchObject({ revision: entry.revision });
});

test("compiler diagnostics include locations and do not create registry entries", async () => {
  const f = await graphFixture();
  writeFileSync(
    f.file,
    `import {loopy} from "@hatimcodes/loopy"; export default loopy("bad", {input:{},run:async()=>1});`,
  );
  const result = await cli(f, "save", f.file);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("[synchronous_run]");
  expect(await Effect.runPromise(Effect.flatMap(Registry.make(f.home), (r) => r.list()))).toEqual(
    [],
  );
});

test("graph reports a missing file path instead of looking up a saved name", async () => {
  const f = fixture("missing-graph", "run: () => null");

  for (const target of ["./typo.loopy.ts", "typo.ts", "nested/typo"]) {
    const result = await cli(f, "graph", target);
    expect(result.code).toBe(1);
    expect(result.stderr).toStartWith(`File not found: ${join(f.cwd, target)}.`);
  }

  expect(readDaemonFile(f.home)).toBeUndefined();
});

test("CLI rejects invalid graph formats, short daemon leases and leases on data commands", async () => {
  const f = await graphFixture();
  expect((await cli(f, "graph", f.file, "--format", "svg")).stderr).toContain(
    "--format json or --format text",
  );
  expect((await cli(f, "daemon", "run", "--lease-ms", "999")).stderr).toContain("at least 1000");
  expect((await cli(f, "runs", "--lease-ms", "2000")).stderr).toContain(
    "Unknown option '--lease-ms' for loopy runs.",
  );
});

test("save starts the daemon on demand and leaves artifact writes to the service", async () => {
  const f = fixture("on-demand", "run: () => null");
  writeFileSync(
    f.file,
    `import {loopy} from "@hatimcodes/loopy"; export default loopy("on-demand", {input:{},run:()=>null});`,
  );
  // List takes no save lock, so both startup contenders must succeed.
  const [result, concurrent] = await Promise.all([cli(f, "save", f.file), cli(f, "list")]);
  const record = readDaemonFile(f.home);

  if (record) {
    onCleanup(async () => {
      process.kill(record.pid, "SIGTERM");
      await waitForExit(record.pid);
    });
  }

  expect(result).toMatchObject({
    code: 0,
    stderr: expect.stringContaining("Saved on-demand (revision "),
  });
  expect(concurrent).toMatchObject({ code: 0, stderr: "" });
  expect(record?.pid).not.toBe(process.pid);
  expect((await registryEntry(f.home, "on-demand")).graph.name).toBe("on-demand");
});

test("list and schedules use the caller workspace when the daemon started elsewhere", async () => {
  const f = await graphFixture();
  const other = join(f.cwd, "other");
  mkdirSync(other);
  const file = join(other, "other.ts");
  writeFileSync(
    file,
    `import {loopy} from "@hatimcodes/loopy"; export default loopy("other", {input:{},run:()=>null});`,
  );
  const caller = { ...f, cwd: other };
  expect((await cli(caller, "save", file, "--cwd", other)).code).toBe(0);
  expect(JSON.parse((await cli(caller, "list")).stdout)).toMatchObject([{ slug: "other" }]);
  expect((await cli(caller, "schedule", "other", "--cron", "* * * * *")).code).toBe(0);
});

test("types uses the daemon's command-help endpoint and writes the returned source", async () => {
  const f = await graphFixture();
  const result = await cli(f, "types", "git", "--out", "git.ts");
  expect(result.code).toBe(0);
  expect(await Bun.file(join(f.cwd, "git.ts")).text()).toContain("defineCommand");
});

test("an absolute source saves globally and an unrelated caller chooses the run workspace", async () => {
  const source = await graphFixture("external-source");
  const caller = { ...fixture("unrelated-caller", "run: () => null"), home: source.home };
  const saved = await cli(caller, "save", source.file);
  expect(saved).toMatchObject({
    code: 0,
    stderr: expect.stringContaining("Saved external-source (revision "),
  });
  expect((await registryEntry(source.home, "external-source")).source).toBe(source.file);
  expect(object((await cli(caller, "graph", "external-source")).stdout)).toEqual(
    object(saved.stdout),
  );
  const run = await cli(caller, "run", "external-source", "--count", "2");
  expect(run).toMatchObject({ code: 0, stderr: "" });
  expect(object(run.stdout)).toMatchObject({ workspace: caller.cwd, status: "queued" });
});

test("HTTP schedule enable, disable and off persist their state", async () => {
  const f = await graphFixture();
  expect((await cli(f, "save", f.file)).code).toBe(0);
  expect(
    await cli(f, "schedule", "compiled", "--cron", "0 * * * *", "--input-json", '{"count":2}'),
  ).toMatchObject({
    code: 0,
    stderr: expect.stringContaining("Run loopy daemon install to start it at login."),
  });

  // The CLI runs with HOME set to the fixture workspace, so an installed service lives there.
  const service = daemonServiceFile(f.cwd);

  if (service !== null) {
    mkdirSync(dirname(service), { recursive: true });
    writeFileSync(service, "");
  }

  for (const [action, enabled] of [
    ["--disable", false],
    ["--enable", true],
  ] as const) {
    const result = await cli(f, "schedule", "compiled", action);
    expect(result.stderr).toBe("");
    expect(object(result.stdout)).toMatchObject({
      enabled,
      input: { count: 2 },
      cron: "0 * * * *",
    });
    expect(JSON.parse((await cli(f, "list")).stdout)).toMatchObject([{ schedule: { enabled } }]);
  }

  expect((await cli(f, "schedule", "compiled", "--off")).code).toBe(0);
  expect(JSON.parse((await cli(f, "list")).stdout)).toMatchObject([{ schedule: null }]);
});

test("a recorded schedule can be retired after its workspace is deleted", async () => {
  const f = await graphFixture();
  const parent = join(f.cwd, "workspaces");
  const alias = join(f.cwd, "linked-workspaces");
  mkdirSync(parent);
  symlinkSync(parent, alias, "dir");
  const workspace = join(alias, "removed");
  mkdirSync(workspace);
  expect((await cli(f, "save", f.file)).code).toBe(0);
  const leaf = join(f.cwd, "direct-link");
  symlinkSync(join("linked-workspaces", "removed"), leaf, "dir");
  const args = ["--cwd", leaf, "schedule", "compiled"];
  expect((await cli(f, ...args, "--cron", "0 0 * * *", "--input-json", '{"count":2}')).code).toBe(
    0,
  );
  rmdirSync(workspace);

  const slugs = await cli(
    f,
    "__complete",
    "bash",
    "4",
    "--",
    "loopy",
    "--cwd",
    workspace,
    "schedule",
    "comp",
  );

  expect(slugs.stdout.trim()).toBe("compiled");
  expect((await cli(f, "--cwd", workspace, "schedule", "compiled", "--disable")).code).toBe(0);
  expect((await cli(f, ...args, "--off")).code).toBe(0);
  expect((await cli(f, ...args, "--off")).code).toBe(1);
  expect(await Effect.runPromise(f.store.listSchedules())).toEqual([]);
  expect(existsSync(workspace)).toBe(false);
});

test("HTTP cancel leaves an active owner to stop the run and inspect diagnoses a missing run", async () => {
  const f = await graphFixture();
  await Effect.runPromise(
    f.store.createRun({ ...newRun(), id: "owned", slug: "compiled", workspace: f.cwd }),
  );
  await Effect.runPromise(f.store.claim("owned", "active-owner"));
  const cancelled = await cli(f, "cancel", "owned");
  expect(cancelled.code).toBe(0);
  expect(object(cancelled.stdout)).toMatchObject({ status: "cancelling" });
  expect(cancelled.stderr).toContain("Cancelling run owned. Running steps get SIGTERM");
  expect(object((await cli(f, "inspect", "owned")).stdout).run).toMatchObject({
    status: "cancelling",
    owner: { host: expect.any(String) },
  });
  const missing = await cli(f, "inspect", "missing-run");
  expect(missing.code).toBe(1);
  expect(missing.stderr).toContain("No run 'missing-run'");
});

test("HTTP logs drains every page for normal output and terminal follow", async () => {
  const f = await graphFixture();
  await Effect.runPromise(
    f.store.createRun({ ...newRun(), id: "logged", slug: "compiled", workspace: f.cwd }),
  );
  await Effect.runPromise(f.store.claim("logged", "log-owner"));

  for (const index of [...Array(250).keys()]) {
    await Effect.runPromise(
      f.store.apply({
        runId: "logged",
        token: "log-owner",
        effects: [
          {
            kind: "write_log",
            executionKey: {
              runId: "logged",
              nodeId: decodeBoundary(nodeIdSchema)("0:log"),
              scope: [],
            },
            attempt: 1,
            log: { message: `line ${index}`, data: null },
            at: new Date().toISOString(),
          },
        ],
      }),
    );
  }

  await Effect.runPromise(
    f.store.apply({
      runId: "logged",
      token: "log-owner",
      effects: [
        {
          kind: "finish_run",
          outcome: { status: "succeeded", output: null },
          at: new Date().toISOString(),
        },
      ],
    }),
  );
  await Effect.runPromise(f.store.release("logged", "log-owner"));
  const result = await cli(f, "logs", "logged", "--follow");
  expect(result).toMatchObject({ code: 0, stderr: "" });

  const followed = result.stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));

  expect(followed[0]).toMatchObject({ message: "line 0" });
  expect(followed.at(-1)).toMatchObject({ message: "line 249" });
  expect(followed.map((line) => line.seq)).toEqual(
    [...Array(250).keys()].map((index) => index + 1),
  );
  const normal = await cli(f, "logs", "logged");
  expect(normal).toMatchObject({ code: 0, stderr: "" });
  expect([...normal.stdout.matchAll(/"seq":\s*(\d+)/g)].map((match) => Number(match[1]))).toEqual(
    followed.map((line) => line.seq),
  );
});

test("logs --follow streams logs written while the run is live and stops when it finishes", async () => {
  const f = await graphFixture();
  const at = () => new Date().toISOString();
  await Effect.runPromise(
    f.store.createRun({ ...newRun(), id: "live", slug: "compiled", workspace: f.cwd }),
  );
  await Effect.runPromise(f.store.claim("live", "live-owner"));

  const log = (message: string) => ({
    kind: "write_log" as const,
    executionKey: {
      runId: "live",
      nodeId: decodeBoundary(nodeIdSchema)("0:log"),
      scope: [],
    },
    attempt: 1,
    log: { message, data: null },
    at: at(),
  });

  const write = (message: string) =>
    Effect.runPromise(
      f.store.apply({
        runId: "live",
        token: "live-owner",
        effects: [log(message)],
      }),
    );

  await write("before");
  const child = spawnCli(f, ["logs", "live", "--follow"], "ignore");
  onCleanup(() => child.kill());
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let stdout = "";

  async function readThrough(message: string) {
    while (!stdout.includes(JSON.stringify(message))) {
      const chunk = await reader.read();

      if (chunk.done) {
        throw new Error(`logs --follow exited early: ${await new Response(child.stderr).text()}`);
      }

      stdout += decoder.decode(chunk.value, { stream: true });
    }
  }

  await bounded(readThrough("before"), "historical CLI log", 5000);
  await write("during");
  await bounded(readThrough("during"), "live CLI log before completion", 5000);
  expect((await Effect.runPromise(f.store.getRun("live")))?.status).toBe("running");
  await Effect.runPromise(
    f.store.apply({
      runId: "live",
      token: "live-owner",
      effects: [
        { kind: "finish_run", outcome: { status: "succeeded", output: null }, at: at() },
        log("final transaction"),
      ],
    }),
  );

  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    stdout += decoder.decode(chunk.value, { stream: true });
  }

  expect(await child.exited).toBe(0);
  expect(
    stdout
      .trim()
      .split("\n")
      .map((line) => object(line).message),
  ).toEqual(["before", "during", "final transaction"]);
});

test("HTTP run reports named JSON input errors before creating a run", async () => {
  const f = await graphFixture();
  writeFileSync(
    f.file,
    'import {loopy} from "@hatimcodes/loopy"; export default loopy("compiled",{input:{payload:"json",values:"number[]"},run:()=>null});',
  );
  expect((await cli(f, "save", f.file)).code).toBe(0);

  for (const [field, value, message] of [
    ["payload", "{", "Input --payload must be valid JSON."],
    ["values", '[1,"two"]', "Input --values must be a number[]."],
  ]) {
    const result = await cli(f, "run", "compiled", `--${field}`, value ?? "");
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(message ?? "");
  }

  expect(JSON.parse((await cli(f, "runs")).stdout)).toEqual([]);
});

/** The revision a run pinned, read from the daemon's HTTP API as the dashboard reads it. */
async function runGraph(home: string, id: string) {
  const daemon = readDaemonFile(home);

  const response = await fetch(`http://127.0.0.1:${daemon?.port}/api/runs/${id}/graph`, {
    headers: { Authorization: `Bearer ${daemon?.token}` },
  });

  return object(await response.text());
}

async function registryEntry(home: string, slug: string) {
  const entry = await Effect.runPromise(Effect.flatMap(Registry.make(home), (r) => r.get(slug)));

  if (entry === null) {
    throw new Error(`Expected saved loopy '${slug}'.`);
  }

  return entry;
}
