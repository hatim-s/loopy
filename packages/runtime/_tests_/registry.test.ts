import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { Registry } from "../src/local";
import { saveCompiled } from "../src/local/save-compiled";
import { compiledBody } from "./fixtures/compiled";
import { qualityTestRoot } from "./fixtures/quality-test-root";

function fixture() {
  const root = qualityTestRoot("registry");
  const home = join(root, "home");
  const project = join(root, "project");
  mkdirSync(join(project, ".loopy", "loopies"), { recursive: true });
  const source = join(project, "saved.loopy.ts");
  writeFileSync(source, "");

  return { root, home, project, source };
}

const run = Effect.runPromise;

test("both authored scopes publish globally and keep the compiled graph intact", async () => {
  const f = fixture();
  const author = await run(Registry.make(f.home, f.project));
  const unrelated = await run(Registry.make(f.home, f.root));
  const first = await compiledBody("saved", f.source);
  const second = await compiledBody("saved", f.source, { scope: "global" });

  for (const body of [first, second]) {
    const saved = await run(saveCompiled(author, body));
    expect(await run(unrelated.get("saved"))).toEqual(saved);
    expect(saved.graph).toEqual(body.graph);
    expect(await run(author.listSummaries())).toMatchObject([{ scope: "global" }]);
    expect(existsSync(join(author.projectDirectory, "saved.json"))).toBe(false);
  }

  expect(await run(unrelated.revisionGraph(first.revision))).toEqual(first.graph);
});

test("a save from the owner supersedes its legacy project registration without removing it", async () => {
  const f = fixture();
  const author = await run(Registry.make(f.home, f.project));
  const child = join(f.project, "nested");
  mkdirSync(child);
  const nested = await run(Registry.make(f.home, child));
  const first = await compiledBody("saved", f.source);
  const saved = await run(saveCompiled(author, first));

  const legacyFile = join(author.projectDirectory, "saved.json");
  const before = JSON.stringify(saved);
  writeFileSync(legacyFile, before);

  const second = await compiledBody("saved", f.source, { description: "edited in place" });
  expect(await run(saveCompiled(nested, second))).toMatchObject({ revision: second.revision });
  expect(await run(author.get("saved"))).toMatchObject({ revision: second.revision });
  expect(await run(nested.workspace())).toBe(f.project);
  expect(readFileSync(legacyFile, "utf8")).toBe(before);
});

test("legacy formats leave current entries listable and are protected from a save by slug", async () => {
  const f = fixture();
  const registry = await run(Registry.make(f.home, f.project));
  await run(registry.save(await compiledBody("current", f.source)));
  const file = join(registry.globalDirectory, "old.json");
  const contents = JSON.stringify({ version: 1, slug: "old", source: f.source });
  writeFileSync(file, contents);
  const old = await compiledBody("old", f.source);

  expect((await run(registry.list())).map((entry) => entry.slug)).toEqual(["current"]);
  await expect(run(registry.get("old"))).rejects.toThrow("loopy catalog migrate");
  await expect(run(registry.save({ ...old, replace: true }))).rejects.toThrow(
    "loopy catalog migrate",
  );
  expect(readFileSync(file, "utf8")).toBe(contents);
});
