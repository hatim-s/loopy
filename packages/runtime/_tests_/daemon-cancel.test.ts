import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { finally_, loopy, sh } from "@loopy/sdk";
import { Effect } from "effect";
import { makeLocalService } from "../src/local/service";
import { heldStep, markedProcesses, waitForMarkedExit } from "./fixtures/held-step";
import { fixture, save } from "./fixtures/project";
import { openTestDaemon } from "./fixtures/server";
import { eventually, until, waitForFile } from "./fixtures/wait";

test("cancel kills a running step's process group, runs finally cleanup and reports uncertainty", async () => {
  const held = heldStep();

  const f = fixture(
    loopy("cancel-running", {
      input: {},
      run: () =>
        finally_(
          () => sh([process.execPath, "-e", held.program]),
          () => sh([process.execPath, "-e", 'await Bun.write("cleaned", "yes");']),
        ),
    }),
  );

  await save(f);

  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { store, daemon } = yield* openTestDaemon({ home: f.home, cwd: f.cwd });
        yield* daemon.start;
        yield* Effect.forkChild(daemon.run);
        const service = makeLocalService({ store, home: f.home });
        const run = yield* service.startRun(f.graph.name, {}, f.cwd);
        yield* Effect.promise(() => waitForFile(join(f.cwd, "held")));
        // The step and the background child it started, which shares its process group.
        yield* Effect.promise(() =>
          until("the step and its child", () => markedProcesses(held.marker).length >= 2),
        );

        expect((yield* service.cancelRun(run.id)).status).toBe("cancelling");
        yield* eventually(
          "the run to end",
          Effect.map(store.getRun(run.id), (record) => record?.status === "cancelled"),
        );

        yield* Effect.promise(() => waitForMarkedExit(held.marker));
        expect(existsSync(join(f.cwd, "cleaned"))).toBe(true);

        const snapshot = yield* service.runSnapshot(run.id);
        expect(snapshot.hasUncertainExecutions).toBe(true);
        expect(snapshot.nodeRuns).toContainEqual(
          expect.objectContaining({
            status: "cancelled",
            error: expect.objectContaining({
              code: "uncertain",
              message: expect.stringContaining("Cancelled while running."),
            }),
          }),
        );
      }),
    ),
  );
});
