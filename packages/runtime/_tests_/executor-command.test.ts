import { expect, test } from "bun:test";
import { readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { type AttemptLog, DEFAULT_MAX_OUTPUT_BYTES, isRecord } from "@loopy/core";
import { loopy, sh } from "@loopy/sdk";
import { Effect } from "effect";
import { newRun } from "../../core/_tests_/fixtures/run";
import { receiptPath } from "../src/executor/receipts";
import { activate } from "../src/host";
import { prepareLaunch } from "../src/os/process";
import { commandSpec, fixture } from "./fixtures/executor";
import { fixtureSecretStore } from "./fixtures/secret-store";
import { MemorySqlStore } from "./fixtures/stores";
import { until } from "./fixtures/wait";

const echo = {
  program: "/bin/echo",
  args: ["ok"],
  cwd: null,
  env: {},
  stdin: null,
  timeoutMs: 1000,
  maxOutputBytes: DEFAULT_MAX_OUTPUT_BYTES,
};

test("full inherited environment stays out of sandbox launcher arguments", async () => {
  const f = await fixture();

  const launch = await Effect.runPromise(
    prepareLaunch(
      { ...echo, env: { LOOPY_ENV_PROBE: "private-env-value" } },
      { workspace: f.workspace, mode: "full", protectedHome: f.home, sensitiveEnv: {} },
    ),
  );

  try {
    expect(JSON.stringify(launch.args)).not.toContain("private-env-value");
    expect(launch.stdin).toContain("private-env-value");
  } finally {
    await rm(launch.scratch, { recursive: true, force: true });
  }
});

test("launch refuses a sandbox workspace holding the user's home and any inside the Loopy home", async () => {
  const f = await fixture();

  const cases = [
    { workspace: homedir(), mode: "sandbox", message: "holds your home directory" },
    { workspace: join(f.home, "bundles"), mode: "full", message: "inside the Loopy home" },
  ] as const;

  for (const { workspace, mode, message } of cases) {
    const launch = await Effect.runPromise(
      Effect.flip(
        prepareLaunch(echo, { workspace, mode, protectedHome: f.home, sensitiveEnv: {} }),
      ),
    );

    expect(launch).toMatchObject({ reason: "rejected", message: expect.stringContaining(message) });
  }
});

test("full commands preserve the caller environment and home while sandbox commands isolate them", async () => {
  const f = await fixture();
  const name = "LOOPY_MIGRATION_ENV_PROBE";
  const previous = process.env[name];
  process.env[name] = "caller-value";

  try {
    for (const mode of ["full", "sandbox"] as const) {
      const executor = f.executorFor({ mode });

      const result = await Effect.runPromise(
        executor.execute(
          f.key,
          mode === "full" ? 1 : 2,
          commandSpec(["/bin/sh", "-c", 'printf "%s\\n%s" "$LOOPY_MIGRATION_ENV_PROBE" "$HOME"']),
          new AbortController().signal,
        ),
      );

      if (result.kind !== "succeeded" || !isRecord(result.output)) {
        throw new Error("Environment probe command failed.");
      }

      if (mode === "full") {
        expect(result.output.stdout).toBe(`caller-value\n${process.env.HOME}`);
      } else {
        expect(result.output.stdout).not.toContain("caller-value");
        expect(result.output.stdout).not.toContain(process.env.HOME ?? "home-unset");
      }
    }
  } finally {
    if (previous === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = previous;
    }
  }
});

for (const [limit, argv, options, error] of [
  [
    "timeout",
    ["/bin/sleep", "10"],
    { timeout: 100 },
    {
      code: "execution",
      message: expect.stringContaining("timed out"),
    },
  ],
  [
    "output limit",
    ["printf", "%s", "x".repeat(1024)],
    { maxOutputBytes: 256 },
    {
      code: "output_limit",
    },
  ],
] as const) {
  test(`graph ${limit} survives serialization and stops the subprocess`, async () => {
    const f = await fixture();
    const spec = commandSpec(argv, options);

    const result = await Effect.runPromise(
      f.executor.execute(f.key, 1, spec, new AbortController().signal),
    );

    expect(result).toMatchObject({ kind: "failed", error });
    expect(await Effect.runPromise(f.executor.lookup(f.key, 1))).toMatchObject({
      kind: "finished",
      result,
    });
  });
}

test("literal command arguments reach live stdout and the receipt once", async () => {
  const f = await fixture();
  const controller = new AbortController();
  const published: AttemptLog[] = [];

  const spec = commandSpec([
    process.execPath,
    "-e",
    `process.stdout.write(process.argv[1] + "\\n");
     process.stderr.write("working\\r");
     while (!(await Bun.file("release").exists())) { await Bun.sleep(10); }
     process.stdout.write("finished\\n");`,
    "hello ; $HOME",
  ]);

  const running = Effect.runPromise(
    f.executor
      .execute(f.key, 1, spec, controller.signal, (index, logs) =>
        Effect.sync(() => {
          expect(index).toBe(published.length);
          published.push(...logs);
        }),
      )
      .pipe(Effect.exit),
  );

  try {
    await until("both command streams before completion", () => published.length >= 2);
    expect(published).toEqual(
      expect.arrayContaining([
        { message: "stdout", data: "hello ; $HOME\n" },
        { message: "stderr", data: "working\r" },
      ]),
    );
    expect(await Effect.runPromise(f.receipts.read(f.identity))).toMatchObject({ kind: "started" });

    await Bun.write(join(f.workspace, "release"), "continue");
    const completed = await running;
    expect(completed).toMatchObject({
      _tag: "Success",
      value: {
        kind: "succeeded",
        output: { stdout: "hello ; $HOME\nfinished\n", stderr: "working\r", exitCode: 0 },
        logs: published,
      },
    });
    expect(published).toHaveLength(3);
    expect(await Effect.runPromise(f.executor.lookup(f.key, 1))).toMatchObject({
      kind: "finished",
      result: { logs: published },
    });
  } finally {
    controller.abort();
    await running;
  }
});

for (const mode of ["sandbox", "full"] as const) {
  test(`${mode} commands receive only declared secrets and redact stdout, stderr, errors and receipts`, async () => {
    const f = await fixture();
    const secrets = fixtureSecretStore(f.home);
    // A secret longer than the diagnostic tail must be masked before clipping stderr.
    const token = `private"with\nnewline-${"private".repeat(100)}-end`;
    await Effect.runPromise(secrets.set("TOKEN", token));
    await Effect.runPromise(secrets.set("OTHER", "undeclared"));
    await writeFile(join(f.workspace, ".env"), "OTHER=undeclared\n");

    const executor = f.executorFor({ mode, secrets: ["TOKEN"], secretStore: secrets });

    const spec = commandSpec([
      "/bin/sh",
      "-c",
      'printf %s "$TOKEN"; printf %s "$TOKEN" >&2; test -z "$OTHER" || exit 99; exit 2',
    ]);

    const published: AttemptLog[] = [];

    const result = await Effect.runPromise(
      executor.execute(f.key, 1, spec, new AbortController().signal, (index, logs) =>
        Effect.sync(() => {
          expect(index).toBe(published.length);
          published.push(...logs);
        }),
      ),
    );

    expect(result).toEqual({
      kind: "failed",
      error: {
        code: "exit",
        message: "Command exited with code 2: [redacted]. Inspect stderr and correct the command.",
      },
      exitCode: 2,
      logs: expect.arrayContaining([
        { message: "stdout", data: "[redacted]" },
        { message: "stderr", data: "[redacted]" },
      ]),
    });
    expect(result.logs).toHaveLength(2);
    expect(published).toEqual(result.logs);
    expect(
      await readFile(await Effect.runPromise(receiptPath(f.home, f.key, 1)), "utf8"),
    ).not.toContain("private");
  });

  test(`${mode} commands cannot read or replace daemon receipts`, async () => {
    const f = await fixture();
    const receipt = await Effect.runPromise(receiptPath(f.home, f.key, 1));

    const executor = f.executorFor({ mode });

    const spec = commandSpec([
      "/bin/sh",
      "-c",
      'test ! -r "$1" && ! printf forged > "$1"',
      "probe",
      receipt,
    ]);

    expect(
      await Effect.runPromise(executor.execute(f.key, 1, spec, new AbortController().signal)),
    ).toMatchObject({
      kind: "succeeded",
      output: { exitCode: 0 },
    });
    expect(await Effect.runPromise(executor.lookup(f.key, 1))).toMatchObject({
      kind: "finished",
      result: { kind: "succeeded" },
    });
  });
}

test("command exit errors retain the last 500 characters of stderr", async () => {
  const f = await fixture();
  const stderr = `${"x".repeat(600)}last failure`;
  const spec = commandSpec(["/bin/sh", "-c", 'printf %s "$1" >&2; exit 1', "probe", stderr]);

  expect(
    await Effect.runPromise(f.executor.execute(f.key, 1, spec, new AbortController().signal)),
  ).toMatchObject({
    kind: "failed",
    exitCode: 1,
    error: {
      code: "exit",
      message: `Command exited with code 1: ${stderr.slice(-500)}. Inspect stderr and correct the command.`,
    },
  });
});

for (const accepted of [false, true]) {
  test(`declared successful exit codes are checked before parser execution, accepted=${accepted}`, async () => {
    const f = await fixture();
    await writeFile(
      f.bundle,
      'const result = await Bun.stdin.json(); process.stdout.write(JSON.stringify({parsedExit: result.exitCode}) + "\\n");',
    );
    const spec = commandSpec(["/bin/sh", "-c", "exit 2"]);

    spec.okExitCodes = accepted ? [0, 2] : [0];
    spec.parse = { bundleHash: "a".repeat(64), timeoutMs: 5000 };

    const result = await Effect.runPromise(
      f.executor.execute(f.key, 1, spec, new AbortController().signal),
    );

    expect(result).toMatchObject(
      accepted
        ? { kind: "succeeded", output: { parsedExit: 2 } }
        : {
            kind: "failed",
            error: { code: "exit", message: "Command exited with code 2. Correct the command." },
            exitCode: 2,
          },
    );
  });
}

test("parser execution failures propagate to the stored graph node and run", async () => {
  const f = await fixture();
  await writeFile(f.bundle, 'throw new Error("Parser rejected command output");');

  const graph = loopy("parser-failure", {
    input: {},
    run: () => sh(["printf", "raw"], { retry: { attempts: 1 } }),
  });

  const node = graph.nodes.find((node) => node.kind === "command");

  if (node?.kind !== "command") {
    throw new Error("Expected command node");
  }

  node.parse = { module: null, bundleHash: "a".repeat(64) };
  const store = new MemorySqlStore();
  await Effect.runPromise(store.createRun(newRun()));
  expect(
    await Effect.runPromise(activate({ store, executor: f.executor, graph, runId: "run" })),
  ).toMatchObject({
    status: "failed",
    error: expect.stringContaining("Parser rejected command output"),
  });
  expect((await Effect.runPromise(store.getNodeRuns("run")))[0]).toMatchObject({
    status: "failed",
    attempt: 1,
    error: {
      code: "execution",
      message: expect.stringContaining("Parser rejected command output"),
    },
  });
  expect(await Effect.runPromise(store.getLogs("run"))).toContainEqual(
    expect.objectContaining({ message: "stdout", data: "raw" }),
  );
});
