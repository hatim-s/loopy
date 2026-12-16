import { expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { loopy, sh } from "@loopy/sdk";
import { Effect, Fiber } from "effect";
import { readDaemonFile } from "../src/local";
import { makeLocalService } from "../src/local/service";
import { heldStep, markedProcesses, waitForMarkedExit } from "./fixtures/held-step";
import { fixture, save } from "./fixtures/project";
import { openTestDaemon } from "./fixtures/server";
import { TEST_VERSION } from "./fixtures/version";
import { eventually, waitForFile } from "./fixtures/wait";

// Finishes once the test creates the release file.
const releaseProgram =
  'while (!(await Bun.file("release").exists())) { await Bun.sleep(10); } await Bun.write("first", "done");';

async function saved(name: string, program: string) {
  const f = fixture(
    loopy(name, {
      input: {},
      run: () => [
        sh([process.execPath, "-e", program]),
        sh([process.execPath, "-e", 'await Bun.write("second", "done");']),
      ],
    }),
  );

  await save(f);

  return f;
}

const startRun = (
  f: Awaited<ReturnType<typeof saved>>,
  store: Parameters<typeof makeLocalService>[0]["store"],
) => makeLocalService({ store, home: f.home }).startRun(f.graph.name, {}, f.cwd);

test("stop withdraws discovery, interrupts a step past the grace and leaves the run to the next daemon", async () => {
  const held = heldStep();
  const f = await saved("stop-interrupt", held.program);

  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { store, daemon } = yield* openTestDaemon({
          home: f.home,
          cwd: f.cwd,
          concurrency: 1,
          stopGraceMs: 300,
        });

        yield* daemon.start;
        const running = yield* Effect.forkChild(daemon.run);
        expect(readDaemonFile(f.home)?.version).toBe(TEST_VERSION);
        // Attempts spawn the snapshot under the home, not the package's worker module.
        expect(
          readdirSync(join(f.home, "workers")).filter((name) => name.endsWith(".js")),
        ).toHaveLength(1);

        const run = yield* startRun(f, store);
        yield* Effect.promise(() => waitForFile(join(f.cwd, "held")));
        expect(markedProcesses(held.marker)).not.toHaveLength(0);

        const started = performance.now();
        const stopping = yield* Effect.forkChild(daemon.stop);
        yield* eventually(
          "discovery to be withdrawn",
          Effect.sync(() => readDaemonFile(f.home) === undefined),
        );
        yield* Fiber.join(stopping);
        yield* Fiber.join(running);
        expect(performance.now() - started).toBeGreaterThanOrEqual(300);
        yield* Effect.promise(() => waitForMarkedExit(held.marker));

        const released = yield* store.getRun(run.id);
        expect(released?.owner).toBeUndefined();
        expect(released?.status).toBe("suspended");
        expect((yield* store.getNodeRuns(run.id))[0]?.status).toBe("running");

        // The next daemon reclaims the run and seals the interrupted attempt as uncertain.
        const next = yield* openTestDaemon({ home: f.home, cwd: f.cwd, store, concurrency: 1 });
        yield* Effect.forkChild(next.daemon.run);
        yield* eventually(
          "the next daemon to finish the run",
          Effect.map(store.getRun(run.id), (record) => record?.status === "failed"),
        );
        expect((yield* store.getNodeRuns(run.id))[0]).toMatchObject({
          status: "failed",
          error: { code: "uncertain" },
        });
        expect(existsSync(join(f.cwd, "second"))).toBe(false);
      }),
    ),
  );
});

test("stop lets a running step finish within the grace and dispatches nothing after it", async () => {
  const f = await saved("stop-drain", releaseProgram);

  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { store, daemon } = yield* openTestDaemon({
          home: f.home,
          cwd: f.cwd,
          concurrency: 1,
          stopGraceMs: 60_000,
        });

        yield* daemon.start;
        yield* Effect.forkChild(daemon.run);
        const run = yield* startRun(f, store);

        yield* eventually(
          "the first step to run",
          Effect.map(store.getNodeRuns(run.id), (nodes) => nodes[0]?.status === "running"),
        );

        const stopping = yield* Effect.forkChild(daemon.stop);
        yield* eventually(
          "discovery to be withdrawn",
          Effect.sync(() => readDaemonFile(f.home) === undefined),
        );
        yield* Effect.promise(() => Bun.write(join(f.cwd, "release"), "go"));
        yield* Fiber.join(stopping);

        const nodes = yield* store.getNodeRuns(run.id);
        expect(nodes[0]?.status).toBe("succeeded");
        // The next node may be persisted as running, but no worker started it.
        expect(nodes[1]?.status ?? "running").toBe("running");
        expect(existsSync(join(f.cwd, "second"))).toBe(false);
        expect((yield* store.getRun(run.id))?.owner).toBeUndefined();

        const next = yield* openTestDaemon({ home: f.home, cwd: f.cwd, store, concurrency: 1 });
        yield* Effect.forkChild(next.daemon.run);
        yield* eventually(
          "the next daemon to finish the run",
          Effect.map(store.getRun(run.id), (record) => record?.status === "succeeded"),
        );
        expect(existsSync(join(f.cwd, "second"))).toBe(true);
      }),
    ),
  );
});
