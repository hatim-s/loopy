import { errorMessage } from "../errors";
import type { ExecutionError } from "../executor";
import type { Graph } from "../graph";
import type { Context } from "../graph/context";
import { type NodeRun, nodeRunBase } from "../graph/node-run";
import { type ExecutableNode, isExecutable } from "../graph/nodes";
import type { Json } from "../json";
import { checkOutSchema } from "../record-spec";
import type { EngineEffect } from "./effects";
import { outputError } from "./failure";
import { addMs, finish, indexRuns, type Transition, write } from "./node-run";
import { resolve } from "./resolve";
import { retryDelayMs, shouldRetry } from "./retry";
import { type EngineEvent, type EngineState, nextDeadline, type Sample } from "./state";
import { sequence } from "./traversal";

function completion(
  node: ExecutableNode,
  previous: Extract<NodeRun, { status: "running" }>,
  transition: Transition,
  event: Extract<EngineEvent, { kind: "execution_completed" | "execution_failed" }>,
) {
  const logs = event.kind === "execution_completed" ? event.result.logs : event.logs;

  for (const [index, log] of logs.entries()) {
    transition.effects.push({
      kind: "write_log",
      executionKey: previous.key,
      attempt: previous.attempt,
      index,
      log,
      at: event.at,
    });
  }

  const settled = { ...nodeRunBase(previous), endedAt: event.at, receipt: "finished" as const };
  let error: ExecutionError;

  if (event.kind === "execution_completed") {
    const issue = checkOutSchema(event.result.output, node.out);

    if (!issue) {
      write(transition, { ...settled, status: "succeeded", output: event.result.output });

      return;
    }

    error = outputError(issue);
  } else {
    error = event.error;
  }

  // A cancelled attempt never retries. One that never started records no error.
  if (previous.cancelRequested) {
    write(
      transition,
      error.code === "cancelled"
        ? { ...settled, status: "cancelled" }
        : { ...settled, status: "cancelled", error },
    );
  } else if (previous.attempt < previous.maxAttempts && shouldRetry(error, node.retry)) {
    write(transition, {
      ...settled,
      status: "retrying",
      error,
      nextRetryAt: addMs(event.at, retryDelayMs(previous.attempt)),
    });
  } else {
    write(transition, { ...settled, status: "failed", error });
  }
}

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function validSample(sample: Sample): boolean {
  return sample.valueKind === "uuid"
    ? UUID_V4.test(sample.value)
    : Number.isFinite(sample.value) && sample.value >= 0 && sample.value < 1;
}

// A retrying or rate-limited node keeps the run leased until its retry is due.
function suspend(transition: Transition) {
  const { nodeRuns } = transition.state;
  let waiting = false;

  for (const run of nodeRuns) {
    if (run.status === "running" || run.status === "retrying" || run.status === "rate_limited") {
      return;
    }

    waiting ||= run.status === "waiting" || run.status === "sleeping";
  }

  if (waiting) {
    transition.effects.push({ kind: "suspend_run", wakeAt: nextDeadline(nodeRuns) });
  }
}

function settle(index: Context, transition: Transition, event: EngineEvent): boolean {
  if (!("executionKey" in event)) {
    return true;
  }

  const previous = transition.runs.find(event.executionKey);

  if (event.kind === "rate_limited") {
    if (previous?.status === "running" && previous.attempt === event.attempt) {
      write(transition, {
        ...nodeRunBase(previous),
        status: "rate_limited",
        nextRetryAt: event.retryAt,
      });
    }

    // A cancelling run cancels the node in this turn instead of waiting for its retry.
    return transition.state.cancelling;
  }

  if (previous?.status !== "running") {
    return false;
  }

  const node = index.nodes.get(previous.key.nodeId);

  if (event.kind === "value_sampled") {
    if (node?.kind !== event.sample.valueKind) {
      return false;
    }

    const base = { ...nodeRunBase(previous), endedAt: event.at };

    write(
      transition,
      validSample(event.sample)
        ? { ...base, status: "succeeded", output: event.sample.value }
        : {
            ...base,
            status: "failed",
            error: { code: "validation", message: `Invalid ${node.kind} sample.` },
          },
    );

    return true;
  }

  if (previous.attempt !== event.attempt || !node || !isExecutable(node)) {
    return false;
  }

  completion(node, previous, transition, event);

  return true;
}

const indexes = new WeakMap<Graph, Context>();

function indexGraph(graph: Graph): Context {
  const index = indexes.get(graph) ?? {
    graph,
    nodes: new Map(graph.nodes.map((node) => [node.id, node])),
  };

  indexes.set(graph, index);

  return index;
}

/** Advances a run by one event. A run pins its graph, so never edit one between steps. */
export function step(graph: Graph, state: EngineState, event: EngineEvent) {
  if (state.phase.kind === "finished") {
    return { state, effects: [], settledEffectCount: 0 };
  }

  // Writes replace records as units and never mutate an older snapshot.
  const next = { ...state, nodeRuns: state.nodeRuns.slice() };
  const effects: EngineEffect[] = [];
  const transition = { state: next, effects, runs: indexRuns(next) };
  let settledEffectCount = 0;
  next.cancelling ||= event.kind === "cancel_requested";

  try {
    const indexed = indexGraph(graph);
    const advance = settle(indexed, transition, event);
    settledEffectCount = effects.length;

    if (!advance) {
      return { state: next, effects, settledEffectCount };
    }

    const context = { runs: transition.runs, scope: [], bindings: new Map<string, Json>() };

    const result = sequence(
      {
        graph: indexed,
        transition,
        at: event.at,
        rehydrate: event.kind === "run_started",
        cancelling: transition.state.cancelling,
      },
      graph.entry,
      context,
    );

    switch (result.kind) {
      case "succeeded":
        finish(
          transition,
          {
            status: "succeeded",
            output: graph.outputs === null ? null : resolve(graph.outputs, context),
          },
          event.at,
        );
        break;
      case "failed":
        finish(transition, { status: "failed", error: result.error.message }, event.at);
        break;
      case "cancelled":
        finish(transition, { status: "cancelled" }, event.at);
        break;
      case "pending":
        // A cancelling run keeps its lease so no host loses the request while cleanup waits.
        if (!transition.state.cancelling) {
          suspend(transition);
        }

        break;
    }
  } catch (cause) {
    finish(transition, { status: "failed", error: errorMessage(cause) }, event.at);
  }

  return { state: next, effects, settledEffectCount };
}
