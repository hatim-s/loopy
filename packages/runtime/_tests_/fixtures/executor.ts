import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { graphSchema, nodeIdSchema } from "@loopy/contract";
import type { ExecutionSpec } from "@loopy/core";
import { initialState, step } from "@loopy/core/engine";
import { loopy, sh } from "@loopy/sdk";
import { Schema } from "effect";
import { LocalExecutor } from "../../src/executor";
import { ExecutionWorker } from "../../src/executor/execution";
import { FilesystemReceipts } from "../../src/executor/receipts";
import { qualityTestRoot } from "./quality-test-root";

export async function fixture() {
  const root = qualityTestRoot("executor", { outsideCheckout: true });
  const workspace = join(root, "workspace");
  await mkdir(join(workspace, ".loopy", "loopies"), { recursive: true });
  await Bun.write(join(workspace, "seed"), "workspace");
  const home = join(root, "home");
  await Bun.write(join(home, "bundles", "seed"), "bundle");
  const bundle = join(home, "bundles", "bundle.js");
  const key = { runId: "run", nodeId: Schema.decodeUnknownSync(nodeIdSchema)("0:code"), scope: [] };
  const identity = { executionKey: key, attempt: 1 };
  const receipts = new FilesystemReceipts(home);

  const spec: ExecutionSpec = {
    kind: "code",
    bundleHash: "a".repeat(64),
    input: { name: "Mira" },
    timeoutMs: 3000,
  };

  const executorFor = (options: Partial<ConstructorParameters<typeof LocalExecutor>[0]> = {}) =>
    new LocalExecutor({
      home,
      workspace,
      mode: "sandbox",
      secrets: [],
      bundlePath: () => bundle,
      ...options,
    });

  const worker = () =>
    new ExecutionWorker({
      home,
      workspace,
      mode: "sandbox",
      env: {},
      bundles: { [spec.bundleHash]: bundle },
    });

  const executor = executorFor();

  return {
    root,
    home,
    workspace,
    bundle,
    key,
    identity,
    receipts,
    executor,
    executorFor,
    worker,
    spec,
  };
}

const decodeGraph = Schema.decodeUnknownSync(graphSchema);

export function commandSpec(argv: readonly string[], options?: Parameters<typeof sh>[1]) {
  const graph = decodeGraph(loopy("command", { input: {}, run: () => sh(argv, options) }));

  const dispatch = step(graph, initialState("run", {}), {
    kind: "run_started",
    at: "2026-10-18T00:00:00.000Z",
  }).effects.find((effect) => effect.kind === "dispatch");

  if (dispatch?.kind !== "dispatch" || dispatch.spec.kind !== "command") {
    throw new Error("Expected command dispatch");
  }

  return dispatch.spec;
}
