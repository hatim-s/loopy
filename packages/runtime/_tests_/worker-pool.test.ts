import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { type AttemptLog, ExecutionCancelled, type ExecutionKey } from "@loopy/core";
import { Effect } from "effect";
import { LocalExecutor, openWorkerPool, snapshotWorker } from "../src/executor";
import { fixture } from "./fixtures/executor";
import { fixtureSecretStore } from "./fixtures/secret-store";
import { onCleanup, runScoped } from "./fixtures/test-scope";
import { bounded, waitForExit, waitForFile } from "./fixtures/wait";

// Keep each author process alive until its own release. A shared worker must still isolate
// concurrent inputs, secrets, log streams, cancellation and durable receipts.
const held = `
const { name } = await Bun.stdin.json();
const value = process.env.FIXTURE_VALUE;
require("node:fs").appendFileSync(name + ".runs", "x");
process.stderr.write(JSON.stringify({message: name, data: value}) + "\\n");
await Bun.write(name + ".ready", "ready");
while (!(await Bun.file(name + ".release").exists())) { await Bun.sleep(10); }
console.log(JSON.stringify({name, value, length: value.length}));
`;

async function shared() {
  const f = await fixture();
  const secrets = fixtureSecretStore(f.home);
  await Bun.write(f.bundle, held);
  await Effect.runPromise(secrets.set("FIXTURE_VALUE", "first-value"));
  const snapshot = await Effect.runPromise(snapshotWorker(f.home));
  const worker = await runScoped(openWorkerPool(snapshot, "sandbox"));

  const executor = new LocalExecutor({
    home: f.home,
    workspace: f.workspace,
    mode: "sandbox",
    secrets: ["FIXTURE_VALUE"],
    secretStore: secrets,
    bundlePath: () => f.bundle,
    worker,
  });

  async function start(name: string, index: number, runId = f.key.runId) {
    const key: ExecutionKey = { ...f.key, runId, scope: [{ nodeId: f.key.nodeId, index }] };
    const controller = new AbortController();
    const logs: AttemptLog[] = [];
    const spec = { ...f.spec, input: { name }, timeoutMs: 30000 };

    const result = Effect.runPromise(
      executor
        .execute(key, 1, spec, controller.signal, (offset, batch) =>
          Effect.sync(() => {
            expect(offset).toBe(logs.length);
            logs.push(...batch);
          }),
        )
        .pipe(Effect.result),
    );

    const release = () => Bun.write(join(f.workspace, `${name}.release`), "ok");
    onCleanup(async () => {
      await release();
      controller.abort();
      await result;
    });
    await waitForFile(join(f.workspace, `${name}.ready`));
    const receipt = await Effect.runPromise(f.receipts.read({ executionKey: key, attempt: 1 }));

    if (receipt?.kind !== "started") {
      throw new Error("Expected a started receipt.");
    }

    return {
      pid: receipt.pid,
      release,
      logs,
      controller,
      result,
      replay: () => Effect.runPromise(executor.execute(key, 1, spec, new AbortController().signal)),
      count: () => readFile(join(f.workspace, `${name}.runs`), "utf8"),
    };
  }

  return { start, secrets };
}

test("cancelling one shared attempt leaves its sibling running with its own secrets and logs", async () => {
  const { start, secrets } = await shared();
  const left = await start("left", 0);
  await Effect.runPromise(secrets.set("FIXTURE_VALUE", "rotated"));
  const right = await start("right", 1);
  expect(right.pid).toBe(left.pid);
  left.controller.abort(new ExecutionCancelled());
  const cancelled = await bounded(left.result, "cancelled attempt", 10000);
  expect(cancelled).toMatchObject({
    _tag: "Success",
    success: { kind: "failed", error: { code: "uncertain" } },
  });
  expect(await left.replay()).toMatchObject({
    kind: "failed",
    error: { code: "uncertain" },
    logs: left.logs,
  });
  expect(await left.count()).toBe("x");

  const separate = await start("other", 0, "other-run");
  expect(separate.pid).not.toBe(right.pid);
  await separate.release();
  await right.release();
  expect(await right.result).toMatchObject({
    _tag: "Success",
    success: {
      kind: "succeeded",
      output: { name: "right", value: "[redacted]", length: 7 },
      logs: [{ message: "right", data: "[redacted]" }],
    },
  });
  expect(left.logs).toEqual([{ message: "left", data: "[redacted]" }]);
  expect(right.logs).toEqual([{ message: "right", data: "[redacted]" }]);
  expect(await separate.result).toMatchObject({ success: { kind: "succeeded" } });
  await waitForExit(right.pid);
});

test("losing a shared worker fences each started attempt and replaces the process", async () => {
  const { start } = await shared();
  const first = await start("first", 0);
  const second = await start("second", 1);
  expect(second.pid).toBe(first.pid);

  process.kill(first.pid, "SIGTERM");
  await waitForExit(first.pid);

  for (const attempt of [first, second]) {
    expect(await attempt.result).toMatchObject({ _tag: "Failure" });
    expect(await attempt.replay()).toMatchObject({ kind: "failed", error: { code: "uncertain" } });
    expect(await attempt.count()).toBe("x");
  }

  const next = await start("next", 2);
  expect(next.pid).not.toBe(first.pid);
  await next.release();
  expect(await next.result).toMatchObject({ success: { kind: "succeeded" } });
});
