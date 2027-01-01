import { errorMessage } from "../errors";
import type { Graph } from "../graph";
import { nodeRunBase } from "../graph/node-run";
import { isExecutable } from "../graph/nodes";
import { checkOutSchema } from "../record-spec";
import { outputError } from "./failure";
import { addMs, findNodeRun, finish, type Transition, turnState, write } from "./node-run";
import { resolve } from "./resolve";
import { retryDelayMs, shouldRetry } from "./retry";
import { type EngineEvent, type EngineState, nextDeadline, type Sample } from "./state";
import { sequence } from "./traversal";

function completion(
  graph: Graph,
  transition: Transition,
  event: Extract<EngineEvent, { kind: "execution_completed" | "execution_failed" }>,
) {
  const previous = findNodeRun(transition.state, event.executionKey);

  if (previous?.status !== "running" || previous.attempt !== event.attempt) {
    return false;
  }

  const node = graph.nodes.find((node) => node.id === previous.key.nodeId);

  if (!node || !isExecutable(node)) {
    return false;
  }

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

  const issue =
    event.kind === "execution_completed" ? checkOutSchema(event.result.output, node.out) : null;

  const error = event.kind === "execution_failed" ? event.error : issue && outputError(issue);

  const settled = { ...nodeRunBase(previous), endedAt: event.at, receipt: "finished" as const };

  // A cancelled attempt never retries. One that never started records no error.
  if (error && previous.cancelRequested) {
    write(
      transition,
      error.code === "cancelled"
        ? { ...settled, status: "cancelled" }
        : { ...settled, status: "cancelled", error },
    );
  } else if (error) {
    if (previous.attempt < previous.maxAttempts && shouldRetry(error, node.retry)) {
      write(transition, {
        ...settled,
        status: "retrying",
        error,
        nextRetryAt: addMs(event.at, retryDelayMs(previous.attempt)),
      });
    } else {
      write(transition, { ...settled, status: "failed", error });
    }
  } else if (event.kind === "execution_completed") {
    write(transition, { ...settled, status: "succeeded", output: event.result.output });
  }

  return true;
}

function sampled(
  graph: Graph,
  transition: Transition,
  event: Extract<EngineEvent, { kind: "value_sampled" }>,
) {
  const previous = findNodeRun(transition.state, event.executionKey);

  const node = graph.nodes.find((node) => node.id === previous?.key.nodeId);

  if (previous?.status !== "running" || node?.kind !== event.sample.valueKind) {
    return false;
  }

  // Hosts supply samples through the public reducer, so a value outside its kind's range fails.
  if (validSample(event.sample)) {
    write(transition, {
      ...nodeRunBase(previous),
      status: "succeeded",
      output: event.sample.value,
      endedAt: event.at,
    });
  } else {
    write(transition, {
      ...nodeRunBase(previous),
      status: "failed",
      endedAt: event.at,
      error: { code: "validation", message: `Invalid ${node.kind} sample.` },
    });
  }

  return true;
}

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function validSample(sample: Sample): boolean {
  return sample.valueKind === "uuid"
    ? UUID_V4.test(sample.value)
    : Number.isFinite(sample.value) && sample.value >= 0 && sample.value < 1;
}

// A retrying or rate-limited node keeps the run leased until its retry is due.
function suspend(transition: Transition) {
  if (transition.effects.some((effect) => effect.kind === "dispatch" || effect.kind === "sample")) {
    return;
  }

  if (
    transition.state.nodeRuns.some(
      (run) =>
        run.status === "running" || run.status === "retrying" || run.status === "rate_limited",
    )
  ) {
    return;
  }

  if (
    !transition.state.nodeRuns.some((run) => run.status === "waiting" || run.status === "sleeping")
  ) {
    return;
  }

  transition.effects.push({ kind: "suspend_run", wakeAt: nextDeadline(transition.state.nodeRuns) });
}

function settle(graph: Graph, transition: Transition, event: EngineEvent): boolean {
  switch (event.kind) {
    case "rate_limited": {
      const previous = findNodeRun(transition.state, event.executionKey);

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

    case "execution_completed":
    case "execution_failed":
      return completion(graph, transition, event);
    case "value_sampled":
      return sampled(graph, transition, event);
    default:
      return true;
  }
}

export function step(graph: Graph, state: EngineState, event: EngineEvent) {
  if (state.phase.kind === "finished") {
    return { state, effects: [], settledEffectCount: 0 };
  }

  const transition: Transition = { state: turnState(state), effects: [] };
  let settledEffectCount = 0;

  function snapshot() {
    const { nodeRuns, phase, cancelling } = transition.state;

    return {
      state: { ...state, nodeRuns, phase, cancelling },
      effects: transition.effects,
      settledEffectCount,
    };
  }

  if (event.kind === "cancel_requested") {
    transition.state.cancelling = true;
  }

  try {
    const advance = settle(graph, transition, event);
    settledEffectCount = transition.effects.length;

    if (!advance) {
      return snapshot();
    }

    const result = sequence(
      {
        graph: { graph, nodes: new Map(graph.nodes.map((node) => [node.id, node])) },
        transition,
        at: event.at,
        rehydrate: event.kind === "run_started",
        cancelling: transition.state.cancelling,
      },
      graph.entry,
    );

    switch (result.kind) {
      case "succeeded":
        finish(
          transition,
          {
            status: "succeeded",
            output: graph.outputs === null ? null : resolve(graph.outputs, transition.state),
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

  return snapshot();
}
