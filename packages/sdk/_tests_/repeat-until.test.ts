import { expect, test } from "bun:test";
import { validateGraph } from "@loopy/core";
import { initialState, step } from "@loopy/core/engine";
import { at, complete, dispatches, start } from "../../core/_tests_/fixtures/engine-control";
import { eq, loopy, repeatUntil, sh } from "../src/graph";

function workflow(maxTurns: number) {
  return loopy("repeat", {
    input: { seed: "string" },
    run: ({ input }) =>
      repeatUntil(input.get("seed"), {
        maxTurns,
        step: (previous) => {
          const value = sh(["echo", previous], { label: "turn" }).get("stdout");

          return { value, done: eq(value, "done") };
        },
      }),
  });
}

test("a recovered turn gets the previous result and stops on the first answer", () => {
  const graph = workflow(3);
  expect(validateGraph(graph)).toEqual([]);
  const input = { seed: "start" };
  const first = start(graph, input);
  const [one] = dispatches(first.effects);

  if (!one) {
    throw new Error("Missing initial turn.");
  }

  const second = complete(graph, first.state, one.executionKey, "next");

  const recovered = step(graph, initialState("run", input, second.state.nodeRuns), {
    kind: "run_started",
    at,
  });

  const pending = dispatches(recovered.effects);
  expect(pending).toMatchObject([{ spec: { argv: ["echo", "next"] } }]);
  const [two] = pending;

  if (!two) {
    throw new Error("Missing recovered turn.");
  }

  expect(two.executionKey).not.toEqual(one.executionKey);
  const answer = complete(graph, recovered.state, two.executionKey, "done");
  expect(dispatches(answer.effects)).toEqual([]);
  expect(answer.state.phase).toEqual({
    kind: "finished",
    outcome: { status: "succeeded", output: "done" },
  });
});

test("a turn budget bounds graph construction and execution", () => {
  for (const limit of [0, 1.5, 17]) {
    expect(() => workflow(limit)).toThrow("maxTurns");
  }

  const graph = workflow(1);
  const first = start(graph, { seed: "start" });
  const [one] = dispatches(first.effects);

  if (!one) {
    throw new Error("Missing initial turn.");
  }

  const last = complete(graph, first.state, one.executionKey, "more");
  expect(dispatches(last.effects)).toEqual([]);
  expect(last.state.phase).toMatchObject({ kind: "finished", outcome: { status: "failed" } });
});
