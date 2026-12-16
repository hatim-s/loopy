import assert from "node:assert/strict";
import { join } from "node:path";
import { decodeBoundary, type RunSnapshotView, routes } from "@loopy/contract";
import { Effect } from "effect";
import { io, type Runtime, verify } from "./runtime";

const effects = (runtime: Runtime) =>
  io("read pause effects", () => Bun.file(join(runtime.workspace, "pause-effects")).text());

const release = (runtime: Runtime, stage: string) =>
  io(`release ${stage}`, () => Bun.write(join(runtime.workspace, `finish-${stage}`), ""));

function pause(runtime: Runtime, id: string) {
  return Effect.gen(function* () {
    const result = decodeBoundary(routes.pauseRun.response)(
      JSON.parse(yield* runtime.cli("stop", id)),
    );

    yield* verify(() => {
      assert.equal(result.id, id);
      assert.equal(result.status, "pausing");
    });
  });
}

function parked(runtime: Runtime, id: string, stage: string) {
  return Effect.gen(function* () {
    yield* runtime.until(
      runtime.snapshot(id).pipe(Effect.map(({ run }) => run.status === "paused")),
    );
    const snapshot = yield* runtime.snapshot(id);
    const state = yield* effects(runtime);
    yield* verify(() => {
      assert.equal(snapshot.run.id, id);
      assert.equal(snapshot.run.owner, null);
      assert.equal(state, stage === "first" ? "first\n" : "first\nsecond\n");
    });
    yield* io(`write ${stage} pause`, () =>
      Bun.write(join(runtime.root, `pause-${stage}.json`), JSON.stringify(snapshot, null, 2)),
    );

    return snapshot;
  });
}

function resume(runtime: Runtime, id: string) {
  return Effect.gen(function* () {
    const run = decodeBoundary(routes.resumeRun.response)(
      JSON.parse(yield* runtime.cli("resume", id)),
    );

    yield* verify(() => assert.equal(run.id, id));
  });
}

export const preparePause = (id: string, runtime: Runtime) =>
  Effect.gen(function* () {
    const phase = (name: string) =>
      runtime.until(
        io(`wait for ${name}`, async () => {
          const marker = Bun.file(join(runtime.workspace, "pause-effects"));

          return (await marker.exists()) && (await marker.text()).split("\n").includes(name);
        }),
      );

    yield* phase("first");
    yield* pause(runtime, id);
    yield* release(runtime, "first");
    const drained = yield* parked(runtime, id, "first");
    yield* verify(() =>
      assert.deepEqual(
        drained.nodeRuns.map((node) => node.status),
        ["succeeded"],
      ),
    );

    yield* runtime.stop();
    yield* runtime.start();
    const persisted = yield* runtime.snapshot(id);
    yield* verify(() => assert.deepEqual(persisted.run, drained.run));

    yield* resume(runtime, id);
    yield* phase("second");
    yield* pause(runtime, id);
    yield* runtime.stop("SIGKILL");
    yield* release(runtime, "second");
    yield* runtime.start();
    const crashed = yield* parked(runtime, id, "second");
    yield* verify(() => {
      assert.deepEqual(
        crashed.nodeRuns.map((node) => node.status),
        ["succeeded", "running"],
      );
    });

    yield* resume(runtime, id);
  }).pipe(
    Effect.ensuring(
      Effect.andThen(release(runtime, "first"), release(runtime, "second")).pipe(Effect.orDie),
    ),
  );

export const verifyPause = (snapshot: RunSnapshotView, runtime: Runtime) =>
  Effect.gen(function* () {
    const state = yield* effects(runtime);
    yield* verify(() => {
      assert.equal(snapshot.run.status, "succeeded");

      if (snapshot.run.status === "succeeded") {
        assert.equal(snapshot.run.output, "resumed");
      }

      assert.deepEqual(
        snapshot.nodeRuns.map((node) => [node.attempt, node.status]),
        [
          [1, "succeeded"],
          [1, "succeeded"],
          [1, "succeeded"],
          [1, "succeeded"],
        ],
      );
      assert.equal(state, "first\nsecond\nthird\n");
    });
  });
