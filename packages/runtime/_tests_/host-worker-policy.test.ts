import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { OwnershipError, StorageError } from "@loopy/core";
import { code, loopy, sh } from "@loopy/sdk";
import { Cause, Effect, Fiber } from "effect";
import { newRun } from "../../core/_tests_/fixtures/run";
import { activate } from "../src/host";
import { withBundles } from "./fixtures/compiled";
import { fixture } from "./fixtures/executor";
import { daemonFor } from "./fixtures/service-runtime";
import { MemorySqlStore } from "./fixtures/stores";
import { eventually, waitForFile } from "./fixtures/wait";

for (const kind of ["command", "code"] as const) {
  for (const stop of ["ownership", "root"] as const) {
    test(`${stop} interruption preserves started ${kind} receipt and resumes as uncertain without replay`, async () => {
      const { workspace, bundle, executor, receipts } = await fixture();

      const script =
        'const f = Bun.file("started"); await Bun.write("started", (await f.exists() ? await f.text() : "") + "once\\n"); setInterval(() => {}, 1000);';

      await writeFile(bundle, script);
      let owned = true;

      const store = new MemorySqlStore({ leaseMs: 400 });
      store.heartbeat = () => Effect.sync(() => owned);

      const graph = loopy("worker-policy", {
        input: {},
        run: () =>
          kind === "command"
            ? sh([process.execPath, "--no-env-file", "-e", script])
            : code("work", { in: {}, out: { kind: "value", type: "number" }, module: "./work.ts" }),
      });

      withBundles(graph);

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            yield* store.createRun({ ...newRun(), input: {} });

            const running = yield* Effect.forkChild(
              activate({ store, executor, graph, runId: "run" }),
            );

            yield* Effect.promise(() => waitForFile(join(workspace, "started")));

            const node = (yield* store.getNodeRuns("run")).find(
              (node) => node.status === "running",
            );

            if (!node) {
              throw new Error("Worker started before its node was persisted.");
            }

            const identity = { executionKey: node.key, attempt: 1 };
            const before = yield* receipts.read(identity);
            expect(before?.kind).toBe("started");

            if (stop === "ownership") {
              owned = false;
            } else {
              yield* Fiber.interrupt(running);
            }

            const exit = yield* Fiber.await(running);
            expect(
              exit._tag === "Failure" &&
                (stop === "root"
                  ? Cause.hasInterrupts(exit.cause)
                  : exit.cause.reasons.some(
                      (reason) =>
                        Cause.isFailReason(reason) && reason.error instanceof OwnershipError,
                    )),
            ).toBe(true);
            const interrupted = yield* receipts.read(identity);

            if (interrupted?.kind !== "started") {
              throw new Error("Interrupted receipt was replaced.");
            }

            expect(() => process.kill(interrupted.pid, 0)).toThrow();
            owned = true;
            const result = yield* activate({ store, executor, graph, runId: "run" });
            expect(result.status).toBe("failed");
            expect(yield* executor.lookup(node.key, 1)).toMatchObject({
              kind: "finished",
              result: { kind: "failed", error: { code: "uncertain" } },
            });
            expect(yield* store.getNodeRun(node.key)).toMatchObject({
              status: "failed",
              attempt: 1,
              error: { code: "uncertain" },
            });
            expect(yield* Effect.promise(() => readFile(join(workspace, "started"), "utf8"))).toBe(
              "once\n",
            );
          }),
        ),
      );
    }, 20_000);
  }
}

test("a completed real worker receipt wins after completion apply fails", async () => {
  const { workspace, executor } = await fixture();
  const store = new MemorySqlStore();
  const apply = store.apply.bind(store);

  store.apply = (batch) => {
    if (
      batch.effects.some(
        (effect) => effect.kind === "write_node_run" && effect.nodeRun.status === "succeeded",
      )
    ) {
      store.apply = apply;

      return Effect.fail(
        new StorageError({
          operation: "apply",
          reason: "unavailable",
          cause: "fixture completion",
        }),
      );
    }

    return apply(batch);
  };

  const graph = loopy("finished", {
    input: {},
    run: () =>
      sh([
        process.execPath,
        "--no-env-file",
        "-e",
        'const f = Bun.file("count"); const n = await f.exists() ? Number(await f.text()) : 0; await Bun.write("count", String(n+1)); console.log("ok");',
      ]),
  });

  await Effect.runPromise(store.createRun({ ...newRun(), input: {} }));
  const failed = await Effect.runPromiseExit(activate({ store, executor, graph, runId: "run" }));
  expect(failed._tag).toBe("Failure");
  expect((await Effect.runPromise(store.getRun("run")))?.status).toBe("suspended");
  expect(await Effect.runPromise(activate({ store, executor, graph, runId: "run" }))).toMatchObject(
    { status: "succeeded" },
  );
  expect(await readFile(join(workspace, "count"), "utf8")).toBe("1");
}, 20_000);

test("a real worker publishes logs before graceful daemon stop drains its result", async () => {
  const { workspace, executor } = await fixture();
  const store = new MemorySqlStore();

  const graph = loopy("drain", {
    input: {},
    run: () =>
      sh([
        process.execPath,
        "--no-env-file",
        "-e",
        'console.log("started"); await Bun.write("started", "once"); while (!(await Bun.file("release").exists())) { await Bun.sleep(10); } console.error("finished");',
      ]),
  });

  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const daemon = yield* daemonFor(store, graph, { executor });
        yield* store.createRun({ ...newRun(), input: {} });
        const running = yield* Effect.forkChild(daemon.run);
        yield* Effect.promise(() => waitForFile(join(workspace, "started")));
        yield* eventually(
          "the command's live stdout",
          store.getLogs("run").pipe(Effect.map((logs) => logs[0]?.data === "started\n")),
        );
        expect((yield* store.getRun("run"))?.status).toBe("running");
        const stopping = yield* Effect.forkChild(daemon.stop);
        yield* Effect.yieldNow;
        expect(stopping.pollUnsafe()).toBeUndefined();
        yield* Effect.promise(() => writeFile(join(workspace, "release"), "release"));
        yield* Fiber.join(stopping);
        yield* Fiber.join(running);
        expect((yield* store.getRun("run"))?.status).toBe("succeeded");
        expect(yield* store.getLogs("run")).toMatchObject([
          { seq: 1, message: "stdout", data: "started\n" },
          { seq: 2, message: "stderr", data: "finished\n" },
        ]);
        const node = (yield* store.getNodeRuns("run"))[0];

        if (!node) {
          throw new Error("Missing completed node");
        }

        expect(yield* executor.lookup(node.key, 1)).toMatchObject({
          kind: "finished",
          result: { kind: "succeeded" },
        });
        expect(node.attempt).toBe(1);
      }),
    ),
  );
}, 20_000);
