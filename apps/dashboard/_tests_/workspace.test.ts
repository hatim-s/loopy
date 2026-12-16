import { expect, test } from "bun:test";
import { parseWorkspace } from "../src/lib/workspace";

test("a workspace must be an absolute path, so the daemon never resolves it against its own", () => {
  expect(parseWorkspace("  /work/app ")).toEqual({ valid: true, path: "/work/app" });
  expect(parseWorkspace("   ").valid).toBe(false);
  expect(parseWorkspace("work/app").valid).toBe(false);
  expect(parseWorkspace("~/work/app").valid).toBe(false);
});
