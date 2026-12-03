import { expect, test } from "bun:test";
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Registry } from "@loopy/runtime/local";
import { Effect } from "effect";
import { compiledBody } from "../../runtime/_tests_/fixtures/compiled";
import { qualityTestRoot } from "../../runtime/_tests_/fixtures/quality-test-root";
import { cli } from "./fixtures/cli";

test("catalog reports a mixed preview, imports one slug explicitly and rolls it back offline", async () => {
  const cwd = qualityTestRoot("catalog-cli");
  const home = join(cwd, "home");
  const project = join(cwd, "old-project");
  const directory = join(project, ".loopy", "loopies");
  mkdirSync(directory, { recursive: true });
  const registry = await Effect.runPromise(Registry.make(home, cwd));
  await Effect.runPromise(registry.save(await compiledBody("demo", join(project, "missing.ts"))));
  const file = join(registry.globalDirectory, "demo.json");
  renameSync(file, join(directory, "demo.json"));
  writeFileSync(join(directory, "obsolete.json"), JSON.stringify({ version: 1 }));

  const preview = await cli({ cwd, home }, "catalog", "migrate", "--project", project);
  expect(preview).toMatchObject({ code: 1, stderr: expect.stringContaining("retry by slug") });
  expect(JSON.parse(preview.stdout)).toMatchObject({
    entries: [
      { slug: "demo", status: "would_migrate" },
      { slug: "obsolete", status: "blocked" },
    ],
  });
  expect(existsSync(file)).toBe(false);

  const applied = await cli(
    { cwd, home },
    "catalog",
    "migrate",
    "demo",
    "--project",
    project,
    "--apply",
  );

  expect(applied).toMatchObject({ code: 0, stderr: "" });
  expect(JSON.parse(applied.stdout)).toMatchObject({
    entries: [{ slug: "demo", status: "migrated" }],
  });
  expect(existsSync(file)).toBe(true);

  expect((await cli({ cwd, home }, "catalog", "rollback", "demo", "--apply")).code).toBe(0);
  expect(existsSync(file)).toBe(false);
  expect(existsSync(join(home, "daemon.json"))).toBe(false);
  expect(existsSync(join(home, "runs.sqlite"))).toBe(false);
});
