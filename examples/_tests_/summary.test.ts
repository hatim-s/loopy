import { expect, test } from "bun:test";
import { parseSummary } from "../uacode-asset-sync/prompt";
import { validateRequest } from "../uacode-asset-sync/request";

test("asset summary rejects outside paths, traversal, unsafe characters and unknown checks", () => {
  const request = validateRequest({
    repository: "/fixture/uacode",
    assets: [{ assetClass: "asset", assetId: "id" }],
  });

  const path = "configs/platform-features/ai-agents/asset-repository/fixture.json";
  expect(
    parseSummary(JSON.stringify({ proposedFiles: [path], checks: ["sync-preview"] }), request),
  ).toEqual({ proposedFiles: [path], checks: ["sync-preview"] });

  for (const proposedFiles of [
    ["outside.json"],
    [path.replace("fixture", "../fixture")],
    [path.replace("fixture", "unsafe name")],
  ]) {
    expect(() => parseSummary(JSON.stringify({ proposedFiles, checks: [] }), request)).toThrow(
      "outside",
    );
  }

  expect(() => parseSummary('{"proposedFiles":[],"checks":["invented"]}', request)).toThrow(
    "Invalid check summary",
  );
  expect(() => parseSummary("not JSON", request)).toThrow("Missing or invalid Codex summary");
});
