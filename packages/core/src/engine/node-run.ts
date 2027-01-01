import type { ExecutionKey } from "../graph/key";
import { type NodeRun, nodeRunBase } from "../graph/node-run";
import type { Node } from "../graph/nodes";
import type { NodeId } from "../graph/values";
import type { RunOutcome } from "../model";
import type { EngineEffect } from "./effects";
import type { ResolutionContext } from "./resolve";
import type { EngineState } from "./state";

export type Transition = { state: EngineState; effects: EngineEffect[]; runs: RunScope };

export type Execution<N extends Node = Node> = {
  node: N;
  key: ExecutionKey;
  previous: NodeRun | undefined;
  context: ResolutionContext;
};

// Keep the public node run array in write order. Only this turn needs the scope index.
export class RunScope {
  readonly positions = new Map<string, number>();
  readonly iterations = new Map<NodeId, Map<number, RunScope>>();

  constructor(
    readonly state: EngineState,
    readonly parent?: RunScope,
  ) {}

  child(nodeId: NodeId, index: number): RunScope {
    const items = this.iterations.get(nodeId) ?? new Map<number, RunScope>();
    const child = items.get(index) ?? new RunScope(this.state, this);
    items.set(index, child);
    this.iterations.set(nodeId, items);

    return child;
  }

  at(scope: ExecutionKey["scope"]) {
    return scope.reduce<RunScope>((runs, part) => runs.child(part.nodeId, part.index), this);
  }

  find(key: ExecutionKey) {
    if (this.state.runId !== key.runId) {
      return undefined;
    }

    const runs = key.scope.reduce<RunScope | undefined>(
      (scope, part) => scope?.iterations.get(part.nodeId)?.get(part.index),
      this,
    );

    return runs?.get(key.nodeId);
  }

  get(id: string) {
    const position = this.positions.get(id);

    return position === undefined ? undefined : this.state.nodeRuns[position];
  }
}

export function indexRuns(state: EngineState) {
  const root = new RunScope(state);

  for (const [index, { key }] of state.nodeRuns.entries()) {
    if (key.runId === state.runId) {
      const { positions } = root.at(key.scope);

      if (!positions.has(key.nodeId)) {
        positions.set(key.nodeId, index);
      }
    }
  }

  return root;
}

export function runBase(execution: Execution, at: string, maxAttempts = 1) {
  return execution.previous
    ? nodeRunBase(execution.previous)
    : { key: execution.key, attempt: 1, maxAttempts, startedAt: at, receipt: "none" as const };
}

export function addMs(at: string, ms: number): string {
  return new Date(Date.parse(at) + ms).toISOString();
}

export function write(transition: Transition, nodeRun: NodeRun) {
  const { nodeId, scope } = nodeRun.key;
  const { positions } = transition.runs.at(scope);
  const { nodeRuns } = transition.state;
  const index = positions.get(nodeId) ?? nodeRuns.length;
  positions.set(nodeId, index);
  nodeRuns[index] = nodeRun;
  transition.effects.push({ kind: "write_node_run", nodeRun });
}

export function finish(transition: Transition, outcome: RunOutcome, at: string) {
  transition.state.phase = { kind: "finished", outcome };
  transition.effects.push({ kind: "finish_run", outcome, at });
}
