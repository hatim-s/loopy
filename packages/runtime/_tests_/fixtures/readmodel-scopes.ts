import { decodeBoundary, nodeIdSchema } from "@loopy/contract";
import type { ExecutionKey, NodeRun, Store } from "@loopy/core";
import { Effect } from "effect";
import { newRun } from "../../../core/_tests_/fixtures/run";

const nodeId = decodeBoundary(nodeIdSchema);

const base = { attempt: 1, maxAttempts: 1, startedAt: newRun().createdAt };

function done(runId: string, scope: ExecutionKey["scope"]): NodeRun {
  return {
    ...base,
    key: { runId, nodeId: nodeId("done"), scope },
    status: "succeeded",
    receipt: "finished",
    output: null,
    endedAt: base.startedAt,
  };
}

export async function seedScopes(store: Store) {
  const write = (runId: string, nodes: NodeRun[]) =>
    Effect.runPromise(
      store.apply({
        runId,
        token: "owner",
        effects: nodes.map((nodeRun) => ({ kind: "write_node_run", nodeRun })),
      }),
    );

  for (const id of ["scope-run", "other-run"]) {
    await Effect.runPromise(store.createRun({ ...newRun(), id }));
    await Effect.runPromise(store.claim(id, "owner"));
  }

  const nodes: NodeRun[] = [];

  for (let ordinal = 0; ordinal < 213; ordinal++) {
    const item = done("scope-run", [{ nodeId: nodeId("map"), index: ordinal * 2 }]);
    nodes.push(item);

    if (ordinal % 10 !== 0) {
      nodes.push({
        ...base,
        key: { ...item.key, nodeId: nodeId("approval") },
        status: "waiting",
        receipt: "none",
        wakeAt: null,
      });
    }

    if (ordinal % 3 === 0) {
      nodes.push({
        ...base,
        key: { ...item.key, nodeId: nodeId("error") },
        status: "failed",
        receipt: "finished",
        error: { code: "execution", message: "controlled failure" },
        endedAt: base.startedAt,
      });
    }
  }

  const first = { nodeId: nodeId("map"), index: 0 };
  nodes.push(done("scope-run", [{ nodeId: nodeId("other-map"), index: 0 }]));
  nodes.push(done("scope-run", [{ nodeId: nodeId("outer"), index: 1 }, first]));

  await write("scope-run", nodes);
  await write("other-run", [done("other-run", [first])]);
}
