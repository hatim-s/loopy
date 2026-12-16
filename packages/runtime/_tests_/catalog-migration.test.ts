import { expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { graphView } from "@loopy/contract";
import { canonicalJson, sha256Hex } from "@loopy/core";
import { code, loopy, rescue, sh } from "@loopy/sdk";
import { Effect } from "effect";
import { newRun } from "../../core/_tests_/fixtures/run";
import { makeLocalService, migrateCatalog, Registry, rollbackCatalog } from "../src/local";
import { acquireCatalogLock } from "../src/local/catalog-files";
import { saveCompiled } from "../src/local/save-compiled";
import { builtBody, compiledBody } from "./fixtures/compiled";
import { qualityTestRoot } from "./fixtures/quality-test-root";
import { fixtureSecretStore } from "./fixtures/secret-store";
import { fixtureStore } from "./fixtures/service-runtime";

const run = Effect.runPromise;

async function fixture() {
  const root = qualityTestRoot("catalog-migration");
  const home = join(root, "home");
  const project = join(root, "project");
  const directory = join(project, ".loopy", "loopies");
  const caller = join(root, "caller");
  mkdirSync(directory, { recursive: true });
  mkdirSync(caller);
  const secretStore = fixtureSecretStore(home);
  const registry = await run(Registry.make(home, secretStore));

  const migrate = (mode: "preview" | "apply") =>
    run(migrateCatalog({ home, project, mode, secretStore }));

  return { home, project, directory, caller, registry, migrate, secretStore };
}

test("v2 import upgrades a project with missing source and preserves old pins, schedule and secrets", async () => {
  const f = await fixture();
  const source = join(f.project, "missing.ts");

  const graph = loopy("saved", {
    mode: "full",
    scope: "project",
    secrets: ["TOKEN"],
    schedule: { cron: "0 9 * * *", tz: "Asia/Kolkata" },
    input: {},
    run: () =>
      rescue(
        () => {
          sh.exec(["echo", "fixture"]);

          return code("value", {
            module: "./missing-module.ts",
            in: {},
            out: { kind: "value", type: "number" },
          });
        },
        () => 0,
      ),
  });

  const body = await builtBody(graph, { path: source, workspace: f.project }, "// Archived source");
  const root = graph.nodes.find((node) => node.kind === "rescue");

  if (!root) {
    throw new Error("Fixture requires a rescue.");
  }

  const original = {
    ...graph,
    warnings: [],
    edges: [
      { from: root.id, to: root.body, kind: "next" },
      { from: root.id, to: root.handler, kind: "rescue" },
      ...graph.edges,
    ],
    nodes: graph.nodes.map((node) => {
      if (node.kind === "command") {
        return {
          ...node,
          flagSpec: undefined,
          variants: undefined,
          options: { cwd: node.options.cwd, env: node.options.env, stdin: node.options.stdin },
          retry: { ...node.retry, backoff: "exponential" },
        };
      }

      return node.kind === "code"
        ? { ...node, retry: { ...node.retry, backoff: "exponential" } }
        : node;
    }),
  };

  // This saved format hashed the graph alone, even when it referenced a code bundle.
  const oldHash = await sha256Hex(new TextEncoder().encode(canonicalJson(original)));
  const oldGraph = f.registry.graphPath(oldHash);
  const oldGraphText = JSON.stringify(original, null, 2);
  mkdirSync(dirname(oldGraph), { recursive: true });
  writeFileSync(oldGraph, oldGraphText);

  for (const bundle of body.bundles) {
    const file = f.registry.bundlePath(bundle.bundleHash);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, bundle.bytes);
  }

  if (body.sourceArtifact) {
    await run(f.registry.pinSource("saved", { ...body.sourceArtifact, revision: oldHash }));
  }

  const oldFile = join(f.directory, "saved.json");

  const registration = JSON.stringify({
    ...graph.meta,
    version: 2,
    slug: graph.name,
    graph: original,
    source,
    input: graph.input,
    revision: oldHash,
    bundles: body.bundles.map(({ nodeId, bundleHash }) => ({ nodeId, bundleHash })),
    savedAt: "2026-10-20T00:00:00.000Z",
  });

  writeFileSync(oldFile, registration);

  expect((await f.migrate("preview")).entries).toMatchObject([
    {
      status: "would_migrate",
      previousRevision: oldHash,
      revision: body.revision,
      sourceExists: false,
    },
  ]);
  expect(existsSync(f.registry.globalDirectory)).toBe(false);

  const store = await fixtureStore(f.home);
  const service = makeLocalService({ store, home: f.home, secretStore: f.secretStore });

  const before = await run(
    store.putSchedule({
      workspace: f.project,
      slug: "saved",
      cron: "0 9 * * *",
      tz: "Asia/Kolkata",
      input: {},
      enabled: false,
      nextFireAt: "2026-10-21T03:30:00.000Z",
    }),
  );

  await run(
    store.createRun({
      ...newRun(),
      id: "old-run",
      slug: "saved",
      workspace: f.project,
      revision: oldHash,
    }),
  );
  await run(service.putSecret("TOKEN", "example-secret"));
  const secretsFile = join(f.home, "secrets.json");
  chmodSync(secretsFile, 0o640);
  const secretsBefore = readFileSync(secretsFile, "utf8");

  expect((await f.migrate("preview")).entries).toMatchObject([{ status: "would_migrate" }]);
  expect((await f.migrate("apply")).entries).toMatchObject([{ status: "migrated" }]);
  expect((await f.migrate("apply")).entries).toMatchObject([{ status: "unchanged" }]);
  expect(readFileSync(oldFile, "utf8")).toBe(registration);
  expect(readFileSync(oldGraph, "utf8")).toBe(oldGraphText);
  const saved = await run(f.registry.get("saved"));
  expect(saved).toMatchObject({ source, revision: body.revision });
  expect(canonicalJson(saved?.graph)).toBe(canonicalJson(graph));
  expect(await run(service.runGraph("old-run"))).toEqual({
    revision: oldHash,
    graph: graphView(graph),
  });
  expect(await run(service.graph("saved"))).toMatchObject({ revision: body.revision });
  expect(await run(store.listSchedules())).toEqual([before]);
  expect(statSync(secretsFile).mode & 0o777).toBe(0o640);
  expect(readFileSync(secretsFile, "utf8")).toBe(secretsBefore);
  expect(await run(service.listSecrets())).toEqual(["TOKEN"]);
  // Admission reads the vault to check TOKEN, which may repair its mode, so it runs after.
  expect(await run(service.startRun("saved", {}, f.caller))).toMatchObject({ workspace: f.caller });
  expect(await run(f.registry.revisionSource("saved", body.revision))).toMatchObject({
    status: "available",
    files: [{ content: "// Archived source" }],
  });

  // A secret added after capture must not be copied to a new revision.
  await run(service.putSecret("SOURCE_TEXT", "Archived source"));
  const pin = join(f.home, "sources", "saved", `${body.revision}.json`);
  rmSync(pin);
  await run(rollbackCatalog(f.home, "saved", "apply"));
  expect((await f.migrate("apply")).entries).toMatchObject([{ status: "migrated" }]);
  expect(JSON.parse(readFileSync(pin, "utf8"))).toMatchObject({
    status: "unavailable",
    reason: "redacted",
  });
  expect(await run(f.registry.pinnedSource("saved", oldHash))).toMatchObject({
    status: "available",
    files: [{ content: "// Archived source" }],
  });

  for (const bundle of body.bundles) {
    expect(readFileSync(f.registry.bundlePath(bundle.bundleHash)).equals(bundle.bytes)).toBe(true);
  }
});

test("a missing bundle or busy slug leaves a project import retryable", async () => {
  const f = await fixture();

  const body = await builtBody(
    loopy("offline", {
      input: {},
      run: () =>
        code("work", { module: "./missing.ts", in: {}, out: { kind: "value", type: "number" } }),
    }),
    { path: join(f.project, "offline.ts"), workspace: f.project },
  );

  const entry = await run(saveCompiled(f.registry, body));
  const target = join(f.registry.globalDirectory, "offline.json");
  const projectFile = join(f.directory, "offline.json");
  renameSync(target, projectFile);
  const bundle = body.bundles[0]!;
  const bundleFile = f.registry.bundlePath(bundle.bundleHash);
  rmSync(bundleFile);
  rmSync(f.registry.graphPath(entry.revision));

  expect((await f.migrate("apply")).entries).toMatchObject([
    { status: "blocked", message: expect.stringContaining("is missing") },
  ]);
  writeFileSync(bundleFile, "corrupt");
  expect((await f.migrate("apply")).entries).toMatchObject([
    { status: "blocked", message: expect.stringContaining("do not match their hash") },
  ]);
  writeFileSync(bundleFile, bundle.bytes);
  mkdirSync(`${target}.lock`);
  const release = acquireCatalogLock(target);

  try {
    expect((await f.migrate("apply")).entries).toMatchObject([
      { status: "blocked", message: expect.stringContaining("Another catalog write holds") },
    ]);
  } finally {
    release();
  }

  expect(await run(f.registry.get("offline"))).toBeNull();
  expect((await f.migrate("apply")).entries).toMatchObject([{ status: "migrated" }]);
  expect(await run(f.registry.revisionGraph(entry.revision))).toEqual(body.graph);
  const verified = readFileSync(target, "utf8");
  writeFileSync(
    target,
    JSON.stringify({
      ...entry,
      graph: { ...entry.graph, meta: { ...entry.graph.meta, description: "Changed on disk" } },
    }),
  );
  expect((await f.migrate("apply")).entries).toMatchObject([{ status: "conflict" }]);
  writeFileSync(target, verified);

  const service = makeLocalService({ store: await fixtureStore(f.home), home: f.home });
  await run(service.putSchedule("offline", { cron: "0 0 * * *" }, f.caller));
  expect(await run(rollbackCatalog(f.home, "offline", "apply"))).toEqual({
    slug: "offline",
    status: "restored",
  });
  expect(await run(service.setScheduleEnabled("offline", false, f.caller))).toMatchObject({
    enabled: false,
  });
  await expect(run(service.setScheduleEnabled("offline", true, f.caller))).rejects.toThrow();
  expect(await run(service.deleteSchedule("offline", f.caller))).toEqual({ deleted: true });
  expect(await run(f.registry.get("offline"))).toBeNull();
  expect(JSON.parse(readFileSync(projectFile, "utf8"))).toEqual(entry);
});

test("import reports slug collisions and rollback refuses to replace a later save", async () => {
  const f = await fixture();
  const projectSource = join(f.project, "shared.ts");
  const projectSave = await compiledBody("shared", projectSource);
  const target = join(f.registry.globalDirectory, "shared.json");
  await run(saveCompiled(f.registry, projectSave));
  renameSync(target, join(f.directory, "shared.json"));

  const globalSave = await compiledBody("shared", join(f.caller, "shared.ts"), {
    description: "Global owner",
  });

  await run(saveCompiled(f.registry, globalSave));
  expect((await f.migrate("apply")).entries).toMatchObject([
    { status: "conflict", message: expect.stringContaining("another source") },
  ]);
  expect(await run(f.registry.get("shared"))).toMatchObject({ revision: globalSave.revision });
  expect(JSON.parse(readFileSync(join(f.directory, "shared.json"), "utf8"))).toMatchObject({
    revision: projectSave.revision,
  });
  rmSync(target);
  expect((await f.migrate("apply")).entries).toMatchObject([{ status: "migrated" }]);

  const newer = await compiledBody("shared", projectSource, { description: "Later save" });
  await run(saveCompiled(f.registry, newer));
  await expect(run(rollbackCatalog(f.home, "shared", "apply"))).rejects.toThrow(
    "changed after migration",
  );
  expect(await run(f.registry.get("shared"))).toMatchObject({ revision: newer.revision });
});
