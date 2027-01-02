import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { ExecutionSpec } from "@loopy/core";
import { Effect, Schema } from "effect";
import { receiptPath } from "../src/executor/receipts";
import { commandSpec, fixture } from "./fixtures/executor";
import { fixtureSecretStore } from "./fixtures/secret-store";
import { onCleanup } from "./fixtures/test-scope";
import { until, waitForFile } from "./fixtures/wait";

test("code protocol captures stderr logs and leading stdout, and retains its trusted completion receipt", async () => {
  const f = await fixture();
  await writeFile(
    f.bundle,
    `const input = await Bun.stdin.json(); process.stdout.write("noise\\n"); process.stderr.write(JSON.stringify({message: "hello", data: input}) + "\\n"); process.stdout.write(JSON.stringify({input})+"\\n");`,
  );
  expect(await Effect.runPromise(f.executor.lookup(f.key, 1))).toEqual({ kind: "none" });

  const result = await Effect.runPromise(
    f.executor.execute(f.key, 1, f.spec, new AbortController().signal),
  );

  expect(result).toEqual({
    kind: "succeeded",
    output: { input: f.spec.input },
    logs: [
      { message: "hello", data: f.spec.input },
      { message: "stdout", data: "noise\n" },
    ],
  });
  expect(await Effect.runPromise(f.executor.lookup(f.key, 1))).toMatchObject({
    kind: "finished",
    result,
  });
  expect(
    await Effect.runPromise(f.executor.execute(f.key, 1, f.spec, new AbortController().signal)),
  ).toEqual(result);
});

test("code sandbox cannot read a sibling host file or write outside the workspace in either mode", async () => {
  const f = await fixture();
  const privateFile = join(f.root, "private.ts");
  await writeFile(privateFile, "export default 'private';");
  await writeFile(
    f.bundle,
    `let read = false, write = false, imported = false; try {await Bun.file(${JSON.stringify(privateFile)}).text(); read = true;} catch {} try {await Bun.write(${JSON.stringify(join(f.root, "escape"))}, "bad"); write = true;} catch {} try {await import(${JSON.stringify(privateFile)}); imported = true;} catch {} process.stdout.write(JSON.stringify({read, write, imported})+"\\n");`,
  );

  for (const [index, mode] of (["sandbox", "full"] as const).entries()) {
    const executor = f.executorFor({ mode });

    expect(
      await Effect.runPromise(
        executor.execute(f.key, index + 1, f.spec, new AbortController().signal),
      ),
    ).toMatchObject({ kind: "succeeded", output: { read: false, write: false, imported: false } });
  }
});

test("timeout terminates the process group including an inherited grandchild", async () => {
  const f = await fixture();
  await writeFile(
    f.bundle,
    `const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], {stdout: "inherit", stderr: "inherit"}); await Bun.write("child.pid", String(child.pid)); setInterval(() => {}, 1000);`,
  );

  // The timeout must outlast bun startup on a loaded machine, or no grandchild exists to check.
  const result = await Effect.runPromise(
    f.executor.execute(f.key, 1, { ...f.spec, timeoutMs: 2000 }, new AbortController().signal),
  );

  expect(result).toMatchObject({
    kind: "failed",
    error: { code: "execution", message: expect.stringContaining("timed out") },
  });
  const pid = Number(await readFile(join(f.workspace, "child.pid"), "utf8"));
  expect(() => process.kill(pid, 0)).toThrow();
});

async function killCallerAfter(
  f: Awaited<ReturnType<typeof fixture>>,
  spec: ExecutionSpec,
  ready: () => Promise<boolean>,
) {
  const { home, workspace, bundle, key } = f;

  const caller = Bun.spawn(
    [process.execPath, "--no-env-file", resolve(import.meta.dir, "fixtures/executor-caller.ts")],
    {
      env: { PATH: process.env.PATH },
      stdin: new Response(JSON.stringify({ home, workspace, bundle, key, spec })),
      stdout: "ignore",
      stderr: "ignore",
    },
  );

  try {
    await ready();
  } finally {
    caller.kill("SIGKILL");
    await caller.exited;
    await writeFile(join(workspace, "release"), "release");
  }

  // Re-execution waits for the surviving worker to publish its receipt.
  return Effect.runPromise(f.executor.execute(key, 1, spec, new AbortController().signal));
}

test("a worker finishes its receipt after the caller process is killed", async () => {
  const f = await fixture();
  // The bundle finishes only after the caller is gone, so the worker must outlive its caller.
  await writeFile(
    f.bundle,
    'while (!(await Bun.file("release").exists())) { await Bun.sleep(10); } process.stdout.write("42\\n");',
  );

  const result = await killCallerAfter(f, f.spec, () =>
    until(
      "the worker to claim its receipt",
      async () => (await Effect.runPromise(f.executor.lookup(f.key, 1))).kind === "started",
    ),
  );

  expect(result).toMatchObject({ kind: "succeeded", output: 42 });
});

test("a command writes its receipt when its caller disconnects after the first live log", async () => {
  const f = await fixture();

  const spec = {
    ...commandSpec([
      process.execPath,
      "-e",
      `process.stdout.write("before\\n");
       while (!(await Bun.file("release").exists())) { await Bun.sleep(10); }
       process.stdout.write("after\\n");`,
    ]),
    timeoutMs: 15_000,
  };

  const result = await killCallerAfter(f, spec, () =>
    waitForFile(join(f.workspace, "received-log")),
  );

  expect(result).toEqual({
    kind: "succeeded",
    output: { stdout: "before\nafter\n", stderr: "", exitCode: 0 },
    logs: [
      { message: "stdout", data: "before\n" },
      { message: "stdout", data: "after\n" },
    ],
  });
});

test("only declared secrets reach bundles and receipts contain redacted results and logs", async () => {
  const f = await fixture();
  const secrets = fixtureSecretStore(f.home);
  await Effect.runPromise(secrets.set("LOOPY_EXPOSED", "super-private"));
  await Effect.runPromise(secrets.set("LOOPY_UNDECLARED", "also-private"));
  await writeFile(join(f.workspace, ".env"), "LOOPY_UNDECLARED=also-private\n");
  await writeFile(
    f.bundle,
    'process.stderr.write(JSON.stringify({message: process.env.LOOPY_EXPOSED,data:null})+"\\n"); process.stdout.write(JSON.stringify({token:process.env.LOOPY_EXPOSED,other:process.env.LOOPY_UNDECLARED ?? null})+"\\n");',
  );

  const executor = f.executorFor({ secrets: ["LOOPY_EXPOSED"], secretStore: secrets });

  const result = await Effect.runPromise(
    executor.execute(f.key, 1, f.spec, new AbortController().signal),
  );

  expect(result).toMatchObject({
    kind: "succeeded",
    output: { token: "[redacted]", other: null },
    logs: [{ message: "[redacted]", data: null }],
  });
  expect(
    await readFile(await Effect.runPromise(receiptPath(f.home, f.key, 1)), "utf8"),
  ).not.toContain("super-private");

  await Effect.runPromise(secrets.remove("LOOPY_EXPOSED"));
  expect(
    await Effect.runPromise(executor.execute(f.key, 1, f.spec, new AbortController().signal)),
  ).toEqual(result);
});

test("worker bundle preparation fails through the infrastructure channel before claiming", async () => {
  const f = await fixture();

  const executor = f.executorFor({
    secretStore: fixtureSecretStore(f.home),
    bundlePath: () => join(f.home, "missing.js"),
  });

  const result = await Effect.runPromise(
    executor.execute(f.key, 1, f.spec, new AbortController().signal).pipe(Effect.result),
  );

  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "ExecutorError", operation: "execute" },
  });
  expect(await Effect.runPromise(executor.lookup(f.key, 1))).toEqual({ kind: "none" });
});

test("a missing declared secret fails the step without retrying or claiming", async () => {
  const f = await fixture();

  const executor = f.executorFor({
    secrets: ["MISSING_FIXTURE_SECRET"],
    secretStore: fixtureSecretStore(f.home),
  });

  const result = await Effect.runPromise(
    executor.execute(f.key, 1, f.spec, new AbortController().signal),
  );

  expect(result).toMatchObject({
    kind: "failed",
    error: {
      code: "validation",
      message: expect.stringContaining("loopy secret add MISSING_FIXTURE_SECRET"),
    },
  });
  expect(await Effect.runPromise(executor.lookup(f.key, 1))).toEqual({ kind: "none" });
});

test("a workspace inside the Loopy home fails the step before a worker starts", async () => {
  const f = await fixture();

  const executor = f.executorFor({ workspace: f.home, mode: "full" });

  const result = await Effect.runPromise(
    executor.execute(f.key, 1, f.spec, new AbortController().signal),
  );

  expect(result).toMatchObject({
    kind: "failed",
    error: { code: "validation", message: expect.stringContaining("inside the Loopy home") },
  });
  expect(await Effect.runPromise(executor.lookup(f.key, 1))).toEqual({ kind: "none" });
});

test("pre-aborted execution does not launch or claim a worker", async () => {
  const f = await fixture();
  const controller = new AbortController();
  controller.abort();

  const result = await Effect.runPromise(
    f.executor.execute(f.key, 1, f.spec, controller.signal).pipe(Effect.result),
  );

  expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "ExecutorError" } });
  expect(await Effect.runPromise(f.executor.lookup(f.key, 1))).toEqual({ kind: "none" });
});

test("worker abort returns infrastructure failure and reconciles to nonretryable uncertainty", async () => {
  const f = await fixture();
  await writeFile(f.bundle, 'await Bun.write("ready", "ready"); setInterval(() => {}, 1000);');
  const controller = new AbortController();

  const running = Effect.runPromise(
    f.executor
      .execute(f.key, 1, { ...f.spec, timeoutMs: 10000 }, controller.signal)
      .pipe(Effect.result),
  );

  try {
    await waitForFile(join(f.workspace, "ready"));
    controller.abort();
    const result = await running;
    expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "ExecutorError" } });
    expect(await Effect.runPromise(f.executor.lookup(f.key, 1))).toMatchObject({
      kind: "finished",
      result: { kind: "failed", error: { code: "uncertain" } },
    });
  } finally {
    controller.abort();
    await running.catch(() => {});
  }
});

test("a post-claim staging failure stays infrastructure and seals the attempt against replay", async () => {
  const f = await fixture();

  const executor = f.executorFor({ bundlePath: () => f.home });

  const result = await Effect.runPromise(
    executor.execute(f.key, 1, f.spec, new AbortController().signal).pipe(Effect.result),
  );

  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "ExecutorError", cause: { message: expect.stringContaining("copyfile") } },
  });
  expect(await Effect.runPromise(executor.lookup(f.key, 1))).toMatchObject({
    kind: "finished",
    result: { kind: "failed", error: { code: "uncertain" } },
  });
  expect(
    await Effect.runPromise(executor.execute(f.key, 1, f.spec, new AbortController().signal)),
  ).toMatchObject({ kind: "failed", error: { code: "uncertain" } });
});

for (const problem of ["program", "cwd", "env", "loop", "flags"] as const) {
  test(`invalid author ${problem} retains its durable execution diagnostic`, async () => {
    const f = await fixture();
    const program = join(f.workspace, "loop");

    if (problem === "loop") {
      await symlink("loop", program);
    }

    const spec = commandSpec(
      problem === "program"
        ? ["/missing-fixture-program"]
        : problem === "loop"
          ? [program]
          : ["/bin/echo", "ok"],
    );

    if (problem === "cwd") {
      spec.cwd = "missing-fixture-directory";
    }

    if (problem === "env") {
      spec.env = { "INVALID=NAME": "fixture" };
    }

    if (problem === "flags") {
      spec.flags = { unknownFixtureFlag: true };
    }

    const result = await Effect.runPromise(
      f.executor.execute(f.key, 1, spec, new AbortController().signal),
    );

    expect(result).toMatchObject({ kind: "failed", error: { code: "execution" } });

    if (problem === "program") {
      expect(result).toMatchObject({
        error: { message: expect.stringContaining("was not found") },
      });
    }

    expect(await Effect.runPromise(f.executor.lookup(f.key, 1))).toMatchObject({
      kind: "finished",
      result,
    });
  });
}

for (const outcome of ["success", "timeout"] as const) {
  test(`failed scratch cleanup preserves the command's ${outcome} and captured output`, async () => {
    const f = await fixture();

    const lock =
      'mkdir "$TMPDIR/locked"; touch "$TMPDIR/locked/file"; chmod 000 "$TMPDIR/locked"; printf %s "$TMPDIR"';

    const spec = commandSpec(
      ["/bin/sh", "-c", outcome === "timeout" ? `${lock}; sleep 10` : lock],
      { timeout: 2000 },
    );

    const result = await Effect.runPromise(
      f.executor.execute(f.key, 1, spec, new AbortController().signal),
    );

    const stdout = result.logs.find((log) => log.message === "stdout");
    const scratch = Schema.decodeUnknownSync(Schema.NonEmptyString)(stdout?.data);

    onCleanup(async () => {
      if (existsSync(join(scratch, "locked"))) {
        await chmod(join(scratch, "locked"), 0o700);
      }

      await rm(scratch, { recursive: true, force: true });
    });

    expect(result).toMatchObject(
      outcome === "success"
        ? { kind: "succeeded", output: { stdout: scratch, stderr: "", exitCode: 0 } }
        : {
            kind: "failed",
            error: { code: "execution", message: expect.stringContaining("timed out") },
          },
    );
    expect(result.logs).toContainEqual(expect.objectContaining({ message: "cleanup" }));
    expect(await Effect.runPromise(f.executor.lookup(f.key, 1))).toMatchObject({
      kind: "finished",
      result,
    });
  });
}
