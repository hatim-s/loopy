import { type ExecutionKey, sameExecution } from "../graph/key";
import type { NodeRun } from "../graph/node-run";
import type { Node } from "../graph/nodes";
import type { RunOutcome } from "../model";
import type { EngineEffect } from "./effects";
import type { ResolutionContext } from "./resolve";
import type { EngineState } from "./state";

export type Transition = { state: EngineState; effects: EngineEffect[] };

export type Execution<N extends Node = Node> = {
  node: N;
  key: ExecutionKey;
  previous: NodeRun | undefined;
  context: ResolutionContext;
};

export function findNodeRun(nodeRuns: readonly NodeRun[], key: ExecutionKey): NodeRun | undefined {
  return nodeRuns.find((run) => sameExecution(run.key, key));
}

export function runBase(execution: Execution, at: string, maxAttempts = 1) {
  const { key, previous } = execution;

  const base: Pick<
    NodeRun,
    "key" | "attempt" | "maxAttempts" | "startedAt" | "receipt" | "inputView"
  > = {
    key,
    attempt: previous?.attempt ?? 1,
    maxAttempts: previous?.maxAttempts ?? maxAttempts,
    startedAt: previous?.startedAt ?? at,
    receipt: previous?.receipt ?? "none",
  };

  if (previous?.inputView !== undefined) {
    base.inputView = previous.inputView;
  }

  return base;
}

export function addMs(at: string, ms: number): string {
  return new Date(Date.parse(at) + ms).toISOString();
}

export function write(transition: Transition, nodeRun: NodeRun) {
  const index = transition.state.nodeRuns.findIndex((run) => sameExecution(run.key, nodeRun.key));

  if (index < 0) {
    transition.state.nodeRuns.push(nodeRun);
  } else {
    transition.state.nodeRuns[index] = nodeRun;
  }

  transition.effects.push({ kind: "write_node_run", nodeRun });
}

export function finish(transition: Transition, outcome: RunOutcome, at: string) {
  transition.state.phase = { kind: "finished", outcome };
  transition.effects.push({ kind: "finish_run", outcome, at });
}
