import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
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

  return { home, project, source };
}

const run = Effect.runPromise;

test("both authored scopes publish globally and keep the compiled graph intact", async () => {
  const f = fixture();
  const registry = await run(Registry.make(f.home));
  const first = await compiledBody("saved", f.source);
  const second = await compiledBody("saved", f.source, { scope: "global" });

  for (const body of [first, second]) {
    const saved = await run(saveCompiled(registry, body));
    const retrieved = await run(registry.get("saved"));
    expect(retrieved).toEqual(saved);
    retrieved?.graph.nodes.pop();
    expect(await run(registry.get("saved"))).toEqual(saved);
    expect(saved.graph).toEqual(body.graph);
    expect(await run(registry.listSummaries())).toMatchObject([
      { scope: "global", revision: body.revision },
    ]);
    expect(existsSync(join(f.project, ".loopy", "loopies", "saved.json"))).toBe(false);
  }

  const read = registry.revisionGraph(first.revision);
  const [pinned, concurrent] = await Promise.all([run(read), run(read)]);
  pinned.nodes.pop();
  expect(concurrent).toEqual(first.graph);
  expect(await run(read)).toEqual(first.graph);

  const file = registry.graphPath(first.revision);
  const moved = join(f.home, "moved.json");
  renameSync(file, moved);
  await expect(run(read)).rejects.toThrow("is missing");
  symlinkSync(moved, file);
  await expect(run(read)).rejects.toMatchObject({ _tag: "RegistryError", operation: "read graph" });
  rmSync(file);
  writeFileSync(file, JSON.stringify(second.graph));
  await expect(run(read)).rejects.toThrow("pinned revision");
});

test("saving a new revision leaves the legacy registration in place for offline import", async () => {
  const f = fixture();
  const registry = await run(Registry.make(f.home));
  const first = await compiledBody("saved", f.source);
  const saved = await run(saveCompiled(registry, first));

  const legacyFile = join(f.project, ".loopy", "loopies", "saved.json");
  const before = JSON.stringify(saved);
  writeFileSync(legacyFile, before);

  const second = await compiledBody("saved", f.source, { description: "edited in place" });
  expect(await run(saveCompiled(registry, second))).toMatchObject({ revision: second.revision });
  expect(await run(registry.get("saved"))).toMatchObject({ revision: second.revision });
  expect(readFileSync(legacyFile, "utf8")).toBe(before);
});

test("legacy formats leave current entries listable and are protected from a save by slug", async () => {
  const f = fixture();
  const registry = await run(Registry.make(f.home));
  await run(registry.save(await compiledBody("current", f.source)));
  const file = join(registry.globalDirectory, "old.json");
  const contents = JSON.stringify({ version: 1, slug: "old", source: f.source });
  writeFileSync(file, contents);
  const old = await compiledBody("old", f.source);

  expect((await run(registry.listSummaries())).map((entry) => entry.slug)).toEqual(["current"]);
  await expect(run(registry.get("old"))).rejects.toThrow("loopy catalog migrate");
  await expect(run(registry.save({ ...old, replace: true }))).rejects.toThrow(
    "loopy catalog migrate",
  );
  expect(readFileSync(file, "utf8")).toBe(contents);
});
