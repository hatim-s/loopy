import { scopeHasPrefix } from "../graph/key";
import type { ControlNode, Node } from "../graph/nodes";
import { isScalar, type Json } from "../json";
import { setOwnProperty } from "../validation";
import { predicate } from "./predicate";
import { type ResolutionContext, resolve } from "./resolve";
import { sequence, type Traversal, type TraversalResult } from "./traversal";

function startedItems(
  traversal: Traversal,
  node: Extract<Node, { kind: "map" }>,
  context: ResolutionContext,
  length: number,
) {
  const started = new Set<number>();

  for (const { key } of traversal.transition.state.nodeRuns) {
    const item = key.scope[context.scope.length];

    if (
      item?.nodeId === node.id &&
      item.index < length &&
      scopeHasPrefix(key.scope, context.scope)
    ) {
      started.add(item.index);
    }
  }

  return started;
}

function* mapOrder(started: Set<number>, length: number) {
  yield* [...started].sort((left, right) => left - right);

  for (let index = 0; index < length; index++) {
    if (!started.has(index)) {
      yield index;
    }
  }
}

function mapped(
  traversal: Traversal,
  node: Extract<Node, { kind: "map" }>,
  context: ResolutionContext,
): TraversalResult {
  const items = resolve(node.over, traversal.transition.state, context);

  if (!Array.isArray(items)) {
    throw new Error("map requires an array.");
  }

  const outputs: Json[] = [];
  const started = startedItems(traversal, node, context, items.length);
  let pending = 0;
  let failure: Extract<TraversalResult, { kind: "failed" | "cancelled" }> | undefined;
  // Resume every admitted item in index order before considering new work.
  const order = mapOrder(started, items.length);

  for (const index of order) {
    if (!started.has(index) && (failure || pending >= node.concurrency || traversal.cancelling)) {
      break;
    }

    const item = items[index] ?? null;

    const child = {
      scope: [...context.scope, { nodeId: node.id, index }],
      bindings: new Map([...context.bindings, [node.item, item], [node.index, index]]),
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

  return {
    kind: "succeeded",
    output: outputs,
  };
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
  const { state } = traversal.transition;

  switch (node.kind) {
    case "branch":
      return sequence(
        traversal,
        predicate(node.predicate, state, context) ? node.arms.yes : node.arms.no,
        context,
      );
    case "switch": {
      const on = resolve(node.on, state, context);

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

      if (cleanup.kind !== "succeeded") {
        return cleanup;
      }

      return body;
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
        bindings: new Map([...context.bindings, [node.error, { ...body.error, data: null }]]),
      });
    }
  }
}
