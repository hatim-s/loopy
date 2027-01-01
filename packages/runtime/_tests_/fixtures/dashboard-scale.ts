import { join } from "node:path";
import { type NodeRun, type StoreEffect } from "@loopy/core";
import { code, loopy, map } from "@loopy/sdk";
import { Effect } from "effect";
import { makeLocalService } from "../../src/local";
import { openRunStore } from "../../src/store";
import { runAt } from "./clock";
import { builtBody, compiledBody } from "./compiled";
import { runScoped } from "./test-scope";

/** Seeds one finished 10,000-item map run in `root`, which must hold a registry marker. */
export async function largeMapFixture(root: string) {
  const home = join(root, "home");
  const source = join(root, "reindex-docs.loopy.ts");

  const compiled = await builtBody(
    loopy("reindex-docs", {
      description: "Synthetic completed 10,000-item fixture. No engine or provider calls.",
      input: { items: "string[]" },
      run: ({ input }) =>
        map(
          input.get("items"),
          (item) =>
            code("index-doc", {
              in: { path: item },
              out: { kind: "record", fields: { path: "string" } },
              module: "./index-doc.ts",
            }),
          { onError: "collect" },
        ),
    }),
    { path: source, workspace: root },
    'export default loopy("reindex-docs", ...);\n',
  );

  const at = "2026-10-22T06:00:00.000Z";
  const endedAt = "2026-10-22T06:01:00.000Z";
  let now = Date.parse(at);
  const store = await runScoped(openRunStore(home));
  const onClock = runAt(() => now);

  const service = makeLocalService({ store, home });

  await Effect.runPromise(service.saveRevision("reindex-docs", compiled));
  const runId = "synthetic-map-10000";

  const items = Array.from(
    Array(10000).keys(),
    (index) => `docs/document-${String(index).padStart(5, "0")}.md`,
  );

  const mapNode = compiled.graph.nodes.find((node) => node.kind === "map");
  const work = compiled.graph.nodes.find((node) => node.kind === "code");

  if (!mapNode || !work) {
    throw new Error("Fixture graph lacks its map/code nodes.");
  }

  await onClock(
    store.createRun({
      id: runId,
      slug: "reindex-docs",
      workspace: root,
      revision: compiled.revision,
      input: { items },
      status: "queued",
      createdAt: at,
      updatedAt: at,
    }),
  );
  await onClock(store.claim(runId, "synthetic-owner"));

  for (let base = 0; base < items.length; base += 500) {
    const effects: StoreEffect[] = items.slice(base, base + 500).flatMap((path, offset) => {
      const index = base + offset;

      const node: NodeRun = {
        key: { runId, nodeId: work.id, scope: [{ nodeId: mapNode.id, index }] },
        attempt: 1,
        maxAttempts: 3,
        startedAt: at,
        endedAt,
        receipt: "finished",
        status: "succeeded",
        output: { path },
        inputView: { state: "available", value: { path } },
      };

      return [
        { kind: "write_node_run", nodeRun: node },
        {
          kind: "write_log",
          executionKey: node.key,
          attempt: 1,
          log: { message: `Indexed ${path}`, data: { index, path } },
          at,
        },
      ];
    });

    await onClock(store.apply({ runId, token: "synthetic-owner", effects }));
  }

  const rootEffects: StoreEffect[] = compiled.graph.nodes
    .filter((node) => node.scope === null)
    .map((node) => ({
      kind: "write_node_run",
      nodeRun: {
        key: { runId, nodeId: node.id, scope: [] },
        attempt: 1,
        maxAttempts: 1,
        startedAt: at,
        endedAt,
        receipt: "none",
        status: "succeeded",
        output: items,
      },
    }));

  now = Date.parse(endedAt);
  await onClock(
    store.apply({
      runId,
      token: "synthetic-owner",
      effects: [
        ...rootEffects,
        {
          kind: "finish_run",
          outcome: { status: "succeeded", output: items },
          at: endedAt,
        },
      ],
    }),
  );
  await onClock(store.release(runId, "synthetic-owner"));

  return { store, service, runId, mapNodeId: mapNode.id };
}

/** Seeds 10,000 terminal runs of one loopy in `root`, which must hold a registry marker. */
export async function manyRunsFixture(root: string) {
  const home = join(root, "home");
  const store = await runScoped(openRunStore(home));

  const service = makeLocalService({ store, home });

  const compiled = await compiledBody("queue-drain", join(root, "queue-drain.loopy.ts"));

  await Effect.runPromise(service.saveRevision("queue-drain", compiled));

  const start = Date.parse("2026-10-15T00:00:00.000Z");

  const seed = Effect.gen(function* () {
    for (let index = 0; index < 10000; index++) {
      const at = new Date(start + Math.floor(index / 2) * 60000).toISOString();

      yield* store.createRun({
        id: `run-${String(index).padStart(5, "0")}`,
        slug: "queue-drain",
        workspace: root,
        revision: compiled.revision,
        input: {},
        ...(index % 10 === 0
          ? { status: "failed", error: "Synthetic failure" }
          : { status: "succeeded", output: null }),
        createdAt: at,
        updatedAt: at,
      });
    }
  });

  await Effect.runPromise(seed);

  return { root, store, service };
}
