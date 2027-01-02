import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { canonicalJson, type Graph, revision, sha256Hex } from "@loopy/core";
import { defineCommand, loopy } from "@loopy/sdk";
import { Effect } from "effect";
import { migrateCatalog, Registry, rollbackCatalog } from "../src/local";
import { readHistoricalGraph } from "../src/local/legacy-catalog";
import { saveCompiled } from "../src/local/save-compiled";
import { builtBody, compiledBody } from "./fixtures/compiled";
import { qualityTestRoot } from "./fixtures/quality-test-root";

const run = Effect.runPromise;

function writePin(file: string, contents: string | Uint8Array) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, contents);
}

type HistoricalGraph = Pick<Graph, "name" | "input"> & {
  meta: Omit<Graph["meta"], "schedule"> & { schedule: { cron: string; tz?: string } | null };
};

const parsedCommand = defineCommand(
  { key: "test.parser", program: "echo", parse: "./parser.ts" },
  { kind: "value", type: "string" },
);

function makeFixture() {
  const root = qualityTestRoot("catalog-historical-migration");
  const home = join(root, "home");
  const project = join(root, "project");
  const projectDirectory = join(project, ".loopy", "loopies");
  mkdirSync(projectDirectory, { recursive: true });
  const registry = Effect.runSync(Registry.make(home));

  async function pin(
    version: 2 | 3,
    graph: HistoricalGraph,
    bundle?: { nodeId: string; bundleHash: string },
  ) {
    const { name: slug, meta, input } = graph;
    const source = join(project, `${slug}.ts`);
    const directory = version === 2 ? projectDirectory : registry.globalDirectory;
    const file = join(directory, `${slug}.json`);
    const text = canonicalJson(graph);
    const hash = await sha256Hex(new TextEncoder().encode(text + (bundle?.bundleHash ?? "")));

    const registration = {
      version,
      slug,
      graph,
      revision: hash,
      bundles: bundle ? [{ nodeId: bundle.nodeId, bundleHash: bundle.bundleHash }] : [],
      source,
      savedAt: "2026-11-08T15:30:00.000Z",
      ...(version === 2 && { ...meta, input }),
    };

    const contents = JSON.stringify(registration, null, 2);
    writePin(registry.graphPath(hash), text);
    writePin(file, contents);

    return { file, contents, registration, source, hash, text };
  }

  return { home, project, projectDirectory, registry, pin };
}

test("early v3 with warnings: [] stays list-safe, migrates cleanly, and preserves historical reads", async () => {
  const f = makeFixture();
  const currentSource = join(f.project, "current.ts");
  await run(saveCompiled(f.registry, await compiledBody("current", currentSource)));

  const targetGraph = loopy("v3-warnings", { scope: "global", input: {}, run: () => null });
  const expectedRevision = await revision(targetGraph);
  const original = { ...targetGraph, warnings: [] };
  const { hash: oldHash, text: oldGraphText, source, file, contents } = await f.pin(3, original);

  // One early v3 registration must not break listing current entries.
  expect((await run(f.registry.listSummaries())).map((entry) => entry.slug)).toEqual(["current"]);
  expect((await run(f.registry.listSummaries())).map((summary) => summary.slug)).toEqual([
    "current",
  ]);
  await expect(run(f.registry.get("v3-warnings"))).rejects.toThrow("loopy catalog migrate");
  await expect(
    run(saveCompiled(f.registry, await compiledBody("v3-warnings", source))),
  ).rejects.toThrow("loopy catalog migrate");
  expect(canonicalJson(await run(f.registry.revisionGraph(oldHash)))).toBe(
    canonicalJson(targetGraph),
  );

  for (const mode of ["preview", "apply"] as const) {
    const { entries } = await run(migrateCatalog({ home: f.home, mode }));
    expect(entries).toMatchObject([
      { slug: "current", status: "unchanged" },
      {
        slug: "v3-warnings",
        status: mode === "preview" ? "would_migrate" : "migrated",
        previousRevision: oldHash,
        revision: expectedRevision,
      },
    ]);
  }

  expect((await run(migrateCatalog({ home: f.home, mode: "apply" }))).entries).toMatchObject([
    { slug: "current", status: "unchanged" },
    { slug: "v3-warnings", status: "unchanged" },
  ]);

  expect((await run(f.registry.listSummaries())).map((entry) => entry.slug)).toEqual([
    "current",
    "v3-warnings",
  ]);
  const migrated = await run(f.registry.get("v3-warnings"));
  expect(migrated).toMatchObject({ version: 3, slug: "v3-warnings", revision: expectedRevision });
  expect(canonicalJson(migrated?.graph)).toBe(canonicalJson(targetGraph));
  expect(readFileSync(f.registry.graphPath(oldHash), "utf8")).toBe(oldGraphText);
  expect(canonicalJson(await run(f.registry.revisionGraph(oldHash)))).toBe(
    canonicalJson(targetGraph),
  );

  expect(await run(rollbackCatalog(f.home, "v3-warnings", "apply"))).toEqual({
    slug: "v3-warnings",
    status: "restored",
  });
  expect(readFileSync(file, "utf8")).toBe(contents);
  expect((await run(f.registry.listSummaries())).map((entry) => entry.slug)).toEqual(["current"]);
});

test("v2 schedule omitting tz defaults to UTC while verifying the original pre-normalization hash", async () => {
  const f = makeFixture();

  const normalizedGraph = loopy("v2-no-tz", {
    input: {},
    schedule: { cron: "@daily" },
    run: () => null,
  });

  const normalizedRevision = await revision(normalizedGraph);

  const originalGraph = {
    ...normalizedGraph,
    meta: {
      ...normalizedGraph.meta,
      schedule: { cron: "@daily" },
    },
    warnings: [],
  };

  const { hash: originalHash, text: originalPinText, registration } = await f.pin(2, originalGraph);
  expect(originalHash).not.toBe(normalizedRevision);

  // Pinning the normalized revision against the un-normalized graph must fail hash verification.
  await expect(readHistoricalGraph(originalPinText, normalizedRevision)).rejects.toThrow(
    "does not match its pinned revision",
  );

  // A sibling v2 registration carrying the post-normalization revision instead of the original hash is rejected.
  writePin(
    join(f.projectDirectory, "v2-bad-hash.json"),
    JSON.stringify({
      ...registration,
      slug: "v2-bad-hash",
      graph: { ...originalGraph, name: "v2-bad-hash" },
      revision: normalizedRevision,
      source: join(f.project, "v2-bad-hash.ts"),
    }),
  );

  const preview = await run(migrateCatalog({ home: f.home, project: f.project, mode: "preview" }));

  expect(preview.entries).toMatchObject([
    {
      slug: "v2-bad-hash",
      status: "blocked",
      message: expect.stringContaining("does not match its pinned revision"),
    },
    {
      slug: "v2-no-tz",
      status: "would_migrate",
      previousRevision: originalHash,
      revision: normalizedRevision,
    },
  ]);

  const apply = migrateCatalog({
    home: f.home,
    project: f.project,
    slug: "v2-no-tz",
    mode: "apply",
  });

  expect((await run(apply)).entries).toMatchObject([
    {
      slug: "v2-no-tz",
      status: "migrated",
      previousRevision: originalHash,
      revision: normalizedRevision,
    },
  ]);
  expect((await run(apply)).entries).toMatchObject([{ slug: "v2-no-tz", status: "unchanged" }]);

  const migrated = await run(f.registry.get("v2-no-tz"));
  expect(migrated?.graph.meta.schedule).toEqual({ cron: "@daily", tz: "UTC" });
  expect(canonicalJson(migrated?.graph)).toBe(canonicalJson(normalizedGraph));
  expect(readFileSync(f.registry.graphPath(originalHash), "utf8")).toBe(originalPinText);
  expect((await run(f.registry.revisionGraph(originalHash))).meta.schedule).toEqual({
    cron: "@daily",
    tz: "UTC",
  });
});

test("early v3 with optional command fields and current-ABI parser migrates losslessly", async () => {
  const f = makeFixture();
  const source = join(f.project, "v3-command.ts");

  const normalizedGraph = loopy("v3-command", { input: {}, run: () => parsedCommand() });
  const body = await builtBody(normalizedGraph, { path: source, workspace: f.project });
  const bundle = body.bundles[0];

  if (!bundle) {
    throw new Error("Expected a parser bundle.");
  }

  writePin(f.registry.bundlePath(bundle.bundleHash), bundle.bytes);

  // Early v3 dropped parse.input before it removed warnings and filled command defaults.
  const originalGraph = {
    ...body.graph,
    warnings: [],
    nodes: body.graph.nodes.map((node) => {
      if (node.kind !== "command") {
        return node;
      }

      return {
        ...node,
        flagSpec: undefined,
        variants: undefined,
        options: { cwd: node.options.cwd, env: node.options.env, stdin: node.options.stdin },
      };
    }),
  };

  const { hash: oldHash } = await f.pin(3, originalGraph, bundle);

  expect(await run(f.registry.listSummaries())).toEqual([]);

  const applied = await run(migrateCatalog({ home: f.home, mode: "apply" }));
  expect(applied.entries).toMatchObject([
    {
      slug: "v3-command",
      status: "migrated",
      previousRevision: oldHash,
    },
  ]);

  const migrated = await run(f.registry.get("v3-command"));
  const command = migrated?.graph.nodes.find((node) => node.kind === "command");
  expect(command).toMatchObject({
    flagSpec: null,
    variants: {},
    options: { timeout: null, maxOutputBytes: null },
    parse: { module: "./parser.ts", bundleHash: bundle.bundleHash },
  });
});

test("parse.input blocks only incompatible v2 and early v3 registrations", async () => {
  const f = makeFixture();

  const bytes = new TextEncoder().encode(
    "const input = await Bun.stdin.json(); process.stdout.write(JSON.stringify(input.result.stdout.trim()));",
  );

  const bundleHash = await sha256Hex(bytes);
  writePin(f.registry.bundlePath(bundleHash), bytes);
  const plain = { ...loopy("v2-plain", { input: {}, run: () => null }), warnings: [] };
  await f.pin(2, plain);

  for (const version of [2, 3] as const) {
    const graph = loopy(`v${version}-parser`, { input: {}, run: () => parsedCommand() });

    const original = {
      ...graph,
      warnings: [],
      nodes: graph.nodes.map((node) => {
        if (node.kind !== "command") {
          return node;
        }

        return {
          ...node,
          variants: undefined,
          options: { cwd: node.options.cwd, env: node.options.env, stdin: node.options.stdin },
          retry: version === 2 ? { ...node.retry, backoff: "exponential" } : node.retry,
          parse: {
            bundleHash,
            input: { flags: {} },
            ...(version === 3 && { module: "./parser.ts" }),
          },
        };
      }),
    };

    const { text } = await f.pin(version, original, { nodeId: "0:test.parser", bundleHash });

    // Hash checks precede parser compatibility checks.
    await expect(readHistoricalGraph(text, "0".repeat(64))).rejects.toThrow(
      "does not match its pinned revision",
    );
  }

  const { entries } = await run(
    migrateCatalog({ home: f.home, project: f.project, mode: "apply" }),
  );

  expect(entries).toMatchObject([
    { slug: "v2-parser", status: "blocked" },
    { slug: "v2-plain", status: "migrated" },
  ]);
  const failure = entries[0];

  if (failure?.status === "blocked") {
    expect(failure.message).toContain("parse.input");
    expect(failure.message).toContain("0:test.parser");
    expect(failure.message).toContain(join(f.project, "v2-parser.ts"));
    expect(failure.message).toContain("loopy save");
  }

  expect((await run(f.registry.listSummaries())).map((entry) => entry.slug)).toEqual(["v2-plain"]);
  const preview = await run(migrateCatalog({ home: f.home, mode: "preview" }));
  expect(preview.entries).toMatchObject([
    { slug: "v2-plain", status: "unchanged" },
    { slug: "v3-parser", status: "blocked", message: expect.stringContaining("parse.input") },
  ]);
});

test("corrupt non-legacy version 3 entry still fails catalog reads instead of being hidden", async () => {
  const f = makeFixture();
  await run(saveCompiled(f.registry, await compiledBody("current", join(f.project, "current.ts"))));
  writePin(join(f.registry.globalDirectory, "broken.json"), JSON.stringify({ version: 3 }));

  await expect(run(f.registry.get("broken"))).rejects.toMatchObject({ _tag: "RegistryError" });
  await expect(run(f.registry.listSummaries())).rejects.toMatchObject({ _tag: "RegistryError" });
});
