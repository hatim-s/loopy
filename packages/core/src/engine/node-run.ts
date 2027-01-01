import {
  type ExecutionAddress,
  type ExecutionKey,
  executionKeyString,
  sameExecution,
} from "../graph/key";
import type { NodeRun } from "../graph/node-run";
import type { Node } from "../graph/nodes";
import type { RunOutcome } from "../model";
import type { EngineEffect } from "./effects";
import type { ResolutionContext } from "./resolve";
import type { EngineState } from "./state";

type Positions = Map<string, Map<number | string | undefined, number>>;

type TurnState = EngineState & { positions?: Positions };

export type Transition = { state: TurnState; effects: EngineEffect[] };

// Small turns cost less to scan. Build the index once as a large history is read,
// then record only appends. Replacements keep their original position.
const INDEX_THRESHOLD = 64;

// A plain map normally has thousands of items for just a few nodes. Keep their
// numeric indices instead of copying the run and scope names into every lookup key.
function slot(key: ExecutionAddress) {
  return key.scope.length > 1 ? executionKeyString(key) : key.scope[0]?.index;
}

function remember(positions: Positions, key: ExecutionKey, index: number) {
  let items = positions.get(key.nodeId);

  if (!items) {
    items = new Map();
    positions.set(key.nodeId, items);
  }

  const id = slot(key);

  if (!items.has(id)) {
    items.set(id, index);
  }
}

function indexRuns(runs: NodeRun[]) {
  const positions: Positions = new Map();

  for (const [index, run] of runs.entries()) {
    remember(positions, run.key, index);
  }

  return positions;
}

export function turnState(state: EngineState): TurnState {
  // Writes replace records as units and never mutate an older snapshot.
  const nodeRuns = state.nodeRuns.slice();

  return {
    ...state,
    nodeRuns,
    positions: nodeRuns.length >= INDEX_THRESHOLD ? indexRuns(nodeRuns) : undefined,
  };
}

export type Execution<N extends Node = Node> = {
  node: N;
  key: ExecutionKey;
  previous: NodeRun | undefined;
  context: ResolutionContext;
};

function position(state: TurnState, key: ExecutionAddress) {
  if (state.positions) {
    const index = state.positions.get(key.nodeId)?.get(slot(key));

    if (index === undefined) {
      return -1;
    }

    // A slot only identifies a candidate. Always check the run and ordered scope.
    const candidate = state.nodeRuns[index];

    if (candidate && sameExecution(candidate.key, key)) {
      return index;
    }
  }

  return state.nodeRuns.findIndex((run) => sameExecution(run.key, key));
}

export function findNodeRun(state: TurnState, key: ExecutionAddress): NodeRun | undefined {
  return state.nodeRuns[position(state, key)];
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
  const { state } = transition;
  const index = position(state, nodeRun.key);

  if (index < 0) {
    const size = state.nodeRuns.push(nodeRun);

    if (size === INDEX_THRESHOLD) {
      state.positions = indexRuns(state.nodeRuns);
    } else if (state.positions) {
      remember(state.positions, nodeRun.key, size - 1);
    }
  } else {
    state.nodeRuns[index] = nodeRun;
  }

  transition.effects.push({ kind: "write_node_run", nodeRun });
}

export function finish(transition: Transition, outcome: RunOutcome, at: string) {
  transition.state.phase = { kind: "finished", outcome };
  transition.effects.push({ kind: "finish_run", outcome, at });
}
