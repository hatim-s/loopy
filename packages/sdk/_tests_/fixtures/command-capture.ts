import { expect } from "bun:test";
import { type CommandSpec, renderCommand } from "@loopy/core";
import { complete, onlyDispatch, start } from "../../../core/_tests_/fixtures/engine-control";
import { loopy } from "../../src";

function command(turn: ReturnType<typeof start>) {
  const dispatch = onlyDispatch(turn);

  if (dispatch.spec.kind !== "command") {
    throw new Error("Expected a command dispatch.");
  }

  return { spec: dispatch.spec, key: dispatch.executionKey };
}

/** Inspect the dispatch alone when the test has no parser output to supply. */
export function commandSpec(run: () => void) {
  const graph = loopy("capture", { input: {}, run });
  const first = graph.nodes[0];

  if (first?.kind === "command" && first.parse) {
    first.parse.bundleHash = "a".repeat(64);
  }

  return command(start(graph)).spec;
}

export function capture(run: () => void) {
  const graph = loopy("capture", { input: {}, run });
  const specs: CommandSpec[] = [];
  let turn = start(graph);

  while (turn.state.phase.kind !== "finished") {
    const { spec, key } = command(turn);
    specs.push(spec);
    turn = complete(graph, turn.state, key, "");
  }

  expect(turn.state.phase.outcome.status).toBe("succeeded");

  return specs;
}

export function argv(run: () => void) {
  return capture(run).map((spec) => renderCommand(spec, process.platform));
}
