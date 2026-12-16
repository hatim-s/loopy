import { expect, test } from "bun:test";
import { inputGraph } from "../../core/_tests_/fixtures/graphs";
import { saveHints } from "../src/commands/save";

const REVISION = "caa42a5f00112233";

test("save hints name the run command with required inputs", () => {
  const graph = inputGraph(
    { name: "string", "loud?": "boolean" },
    {
      minItems: {},
      unknownKeys: "reject",
    },
  );

  expect(saveHints(graph, REVISION)).toEqual([
    "Saved input (revision caa42a5f). Run it with: loopy run input --name <string> --wait",
  ]);
});

test("save hints warn about full mode and an inactive declared schedule", () => {
  const base = inputGraph({}, { minItems: {}, unknownKeys: "reject" });

  const graph = {
    ...base,
    meta: { ...base.meta, mode: "full" as const, schedule: { cron: "0 3 * * *", tz: "UTC" } },
  };

  expect(saveHints(graph, REVISION)).toEqual([
    "Saved input (revision caa42a5f). Run it with: loopy run input --wait",
    `input uses mode "full", so its commands run with the daemon's full environment and filesystem access.`,
    "input declares a schedule (0 3 * * *), but it stays inactive until you run loopy schedule input in the workspace where it should run.",
  ]);
});
