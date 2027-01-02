import type { ControlNode, Node } from "../graph/nodes";
import { isScalar, type Json } from "../json";
import { setOwnProperty } from "../validation";
import type { RunScope } from "./node-run";
import { predicate } from "./predicate";
import { type ResolutionContext, resolve } from "./resolve";
import { sequence, type Traversal, type TraversalResult } from "./traversal";

// Resume in input order before admitting fresh items, even if storage returned runs out of order.
function* iterationOrder(length: number, started: ReadonlyMap<number, RunScope> | undefined) {
  if (started) {
    for (const index of [...started.keys()].sort((a, b) => a - b)) {
      if (index < length) {
        yield index;
      }
    }
  }

  for (let index = 0; index < length; index++) {
    if (!started?.has(index)) {
      yield index;
    }
  }
}

function mapped(
  traversal: Traversal,
  node: Extract<Node, { kind: "map" }>,
  context: ResolutionContext,
): TraversalResult {
  const items = resolve(node.over, context);

  if (!Array.isArray(items)) {
    throw new Error("map requires an array.");
  }

  const outputs: Json[] = [];
  const started = context.runs.iterations.get(node.id);
  let pending = 0;
  let failure: Extract<TraversalResult, { kind: "failed" | "cancelled" }> | undefined;

  for (const index of iterationOrder(items.length, started)) {
    if (!started?.has(index) && (failure || pending >= node.concurrency || traversal.cancelling)) {
      break;
    }

    const child = {
      scope: [...context.scope, { nodeId: node.id, index }],
      bindings: new Map(context.bindings)
        .set(node.item, items[index] ?? null)
        .set(node.index, index),
      runs: context.runs.child(node.id, index),
    };

    const result = sequence(traversal, node.body, child);

    switch (result.kind) {
      case "pending":
        pending++;
        break;
      case "cancelled":
        failure ??= result;
        break;
      case "failed":
        if (node.onError === "fail") {
          failure ??= result;
        } else {
          outputs[index] = { ok: false, error: result.error };
        }

        break;
      case "succeeded":
        outputs[index] =
          node.onError === "collect" ? { ok: true, value: result.output } : result.output;
        break;
    }
  }

  if (pending > 0) {
    return { kind: "pending" };
  }

  if (failure) {
    return failure;
  }

  if (traversal.cancelling) {
    return { kind: "cancelled" };
  }

  return { kind: "succeeded", output: outputs };
}

function parallel(
  traversal: Traversal,
  node: Extract<Node, { kind: "parallel" }>,
  context: ResolutionContext,
): TraversalResult {
  const output: Record<string, Json> = {};
  let failure: Extract<TraversalResult, { kind: "failed" | "cancelled" }> | undefined;
  let pending = false;

  for (const [name, entry] of Object.entries(node.branches)) {
    const result = sequence(traversal, entry, context);

    if (result.kind === "pending") {
      pending = true;
    } else if (result.kind === "succeeded") {
      setOwnProperty(output, name, result.output);
    } else {
      failure ??= result;
    }
  }

  // Finish every started branch before unwinding outer cleanup or reporting failure.
  if (pending) {
    return { kind: "pending" };
  }

  return failure ?? { kind: "succeeded", output };
}

export function control(
  traversal: Traversal,
  node: ControlNode,
  context: ResolutionContext,
): TraversalResult {
  switch (node.kind) {
    case "branch":
      return sequence(
        traversal,
        predicate(node.predicate, context) ? node.arms.yes : node.arms.no,
        context,
      );
    case "switch": {
      const on = resolve(node.on, context);

      if (!isScalar(on)) {
        throw new Error("switch requires a scalar value.");
      }

      const entry = Object.hasOwn(node.cases, String(on)) ? node.cases[String(on)] : node.default;

      if (!entry) {
        throw new Error(`switch has no case for '${String(on)}'.`);
      }

      return sequence(traversal, entry, context);
    }

    case "map":
      return mapped(traversal, node, context);
    case "parallel":
      return parallel(traversal, node, context);
    case "finally": {
      const body = sequence(traversal, node.body, context);

      if (body.kind === "pending") {
        return body;
      }

      const cleanup = sequence({ ...traversal, cancelling: false }, node.cleanup, context);

      return cleanup.kind === "succeeded" ? body : cleanup;
    }

    case "rescue": {
      const body = sequence(traversal, node.body, context);

      // While cancelling, the handler is traversed too, so a running handler attempt is stopped
      // and one that never started is cancelled instead of reporting the body's failure.
      if (body.kind !== "failed") {
        return body;
      }

      return sequence(traversal, node.handler, {
        ...context,
        bindings: new Map(context.bindings).set(node.error, { ...body.error, data: null }),
      });
    }
  }
}
