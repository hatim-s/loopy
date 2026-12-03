import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { canonicalJson, revision, sha256Hex } from "@loopy/core";
import { defineCommand, loopy } from "@loopy/sdk";
import { Effect } from "effect";
import { LocalExecutor } from "../src/executor";
import { runnerSource } from "../src/executor/protocol";
import { migrateCatalog, Registry, rollbackCatalog } from "../src/local";
import { readHistoricalGraph } from "../src/local/legacy-catalog";
import { saveCompiled } from "../src/local/save-compiled";
import { builtBody, compiledBody } from "./fixtures/compiled";
import { commandSpec, fixture as executorFixture } from "./fixtures/executor";
import { qualityTestRoot } from "./fixtures/quality-test-root";

const run = Effect.runPromise;

async function sha256Text(text: string): Promise<string> {
  return sha256Hex(new TextEncoder().encode(text));
}

function writePin(file: string, contents: string | Uint8Array) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, contents);
}

async function bundleEntry(contents: string): Promise<Uint8Array<ArrayBuffer>> {
  const result = await Bun.build({
    throw: false,
    entrypoints: ["loopy-runner:entry"],
    target: "bun",
    format: "esm",
    minify: true,
    plugins: [
      {
        name: "historical-parser-bundle",
        setup(build) {
          build.onResolve({ filter: /^loopy-runner:entry$/ }, () => ({
            path: "entry",
            namespace: "loopy-runner",
          }));
          build.onLoad({ filter: /.*/, namespace: "loopy-runner" }, () => ({
            contents,
            loader: "ts",
          }));
        },
      },
    ],
  });

  const output = result.outputs[0];

  if (!result.success || !output) {
    throw new Error(`Failed to build test parser bundle: ${result.logs.join("\n")}`);
  }

  return new Uint8Array(await output.arrayBuffer());
}

/** Historical v2 parser runner wrapper (invoked run(input.result, input.input)). */
function legacyParserRunnerSource(moduleFile: string): string {
  return `
    import {fileURLToPath} from "node:url";
    const main = process.argv[1] === fileURLToPath(import.meta.url);
    const {default: run} = await import(${JSON.stringify(moduleFile)});
    export default run;
    if (main) {
      const input = await Bun.stdin.json();
      const output = await run(input.result, input.input);
      process.stdout.write("\\n" + JSON.stringify(output ?? null) + "\\n");
    }
  `;
}

function makeFixture() {
  const root = qualityTestRoot("catalog-historical-migration");
  const home = join(root, "home");
  const project = join(root, "project");
  const projectDirectory = join(project, ".loopy", "loopies");
  mkdirSync(projectDirectory, { recursive: true });
  const registry = Effect.runSync(Registry.make(home));

  return { root, home, project, projectDirectory, registry };
}

test("early v3 with warnings: [] stays list-safe, migrates cleanly, and preserves historical reads", async () => {
  const f = makeFixture();
  const currentSource = join(f.project, "current.ts");
  await run(saveCompiled(f.registry, await compiledBody("current", currentSource)));

  const source = join(f.project, "v3-warnings.ts");
  const targetGraph = loopy("v3-warnings", { scope: "global", input: {}, run: () => null });
  const expectedRevision = await revision(targetGraph);

  const originalGraph = { ...targetGraph, warnings: [] };
  const oldHash = await sha256Text(canonicalJson(originalGraph));
  const oldGraphText = canonicalJson(originalGraph);
  writePin(f.registry.graphPath(oldHash), oldGraphText);

  const registrationText = JSON.stringify(
    {
      version: 3,
      slug: "v3-warnings",
      graph: originalGraph,
      revision: oldHash,
      bundles: [],
      source,
      savedAt: "2026-11-08T15:30:00.000Z",
    },
    null,
    2,
  );

  const globalFile = join(f.registry.globalDirectory, "v3-warnings.json");
  writePin(globalFile, registrationText);

  // One early v3 registration must not break listing current entries.
  expect((await run(f.registry.list())).map((entry) => entry.slug)).toEqual(["current"]);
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

  const preview = await run(migrateCatalog({ home: f.home, mode: "preview" }));
  expect(preview.entries).toMatchObject([
    { slug: "current", status: "unchanged" },
    {
      slug: "v3-warnings",
      status: "would_migrate",
      previousRevision: oldHash,
      revision: expectedRevision,
    },
  ]);

  const applied = await run(migrateCatalog({ home: f.home, mode: "apply" }));
  expect(applied.entries).toMatchObject([
    { slug: "current", status: "unchanged" },
    {
      slug: "v3-warnings",
      status: "migrated",
      previousRevision: oldHash,
      revision: expectedRevision,
    },
  ]);
  expect((await run(migrateCatalog({ home: f.home, mode: "apply" }))).entries).toMatchObject([
    { slug: "current", status: "unchanged" },
    { slug: "v3-warnings", status: "unchanged" },
  ]);

  expect((await run(f.registry.list())).map((entry) => entry.slug)).toEqual([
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
  expect(readFileSync(globalFile, "utf8")).toBe(registrationText);
  expect((await run(f.registry.list())).map((entry) => entry.slug)).toEqual(["current"]);
});

test("v2 schedule omitting tz defaults to UTC while verifying the original pre-normalization hash", async () => {
  const f = makeFixture();
  const source = join(f.project, "v2-no-tz.ts");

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

  const originalHash = await sha256Text(canonicalJson(originalGraph));
  expect(originalHash).not.toBe(normalizedRevision);
  const originalPinText = canonicalJson(originalGraph);
  writePin(f.registry.graphPath(originalHash), originalPinText);

  // Pinning the normalized revision against the un-normalized graph must fail hash verification.
  await expect(readHistoricalGraph(originalPinText, normalizedRevision)).rejects.toThrow(
    "does not match its pinned revision",
  );

  const registration = {
    version: 2,
    slug: "v2-no-tz",
    scope: "project",
    graph: originalGraph,
    revision: originalHash,
    bundles: [],
    source,
    description: null,
    input: {},
    schedule: { cron: "@daily" },
    mode: "sandbox",
    secrets: [],
    savedAt: "2026-11-07T15:00:00.000Z",
  };

  writePin(join(f.projectDirectory, "v2-no-tz.json"), JSON.stringify(registration, null, 2));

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

  const applied = await run(
    migrateCatalog({ home: f.home, project: f.project, slug: "v2-no-tz", mode: "apply" }),
  );

  expect(applied.entries).toMatchObject([
    {
      slug: "v2-no-tz",
      status: "migrated",
      previousRevision: originalHash,
      revision: normalizedRevision,
    },
  ]);
  expect(
    (
      await run(
        migrateCatalog({ home: f.home, project: f.project, slug: "v2-no-tz", mode: "apply" }),
      )
    ).entries,
  ).toMatchObject([{ slug: "v2-no-tz", status: "unchanged" }]);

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

  const parsedCommand = defineCommand(
    {
      key: "test.echo",
      program: "echo",
      parse: "./parser.ts",
    },
    { kind: "value", type: "string" },
  );

  const normalizedGraph = loopy("v3-command", { input: {}, run: () => parsedCommand() });
  const body = await builtBody(normalizedGraph, { path: source, workspace: f.project });
  const bundle = body.bundles[0];

  if (!bundle) {
    throw new Error("Expected a parser bundle.");
  }

  writePin(f.registry.bundlePath(bundle.bundleHash), bundle.bytes);

  // Early v3 after afb7cc53 dropped parse.input, but still wrote warnings: [] and omitted command nulls.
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

  const oldHash = await sha256Text(canonicalJson(originalGraph) + bundle.bundleHash);
  writePin(f.registry.graphPath(oldHash), canonicalJson(originalGraph));

  writePin(
    join(f.registry.globalDirectory, "v3-command.json"),
    JSON.stringify(
      {
        version: 3,
        slug: "v3-command",
        graph: originalGraph,
        revision: oldHash,
        bundles: [{ nodeId: bundle.nodeId, bundleHash: bundle.bundleHash }],
        source,
        savedAt: "2026-11-08T15:40:00.000Z",
      },
      null,
      2,
    ),
  );

  expect(await run(f.registry.list())).toEqual([]);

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

test("old parse.input bundles are incompatible with the current parser runtime ABI and block migration per-entry", async () => {
  // Part 1: Empirically prove old vs new parser bundle ABI against the current LocalExecutor.
  const exec = await executorFixture();
  const parserModule = join(exec.workspace, "parser.ts");
  writeFileSync(
    parserModule,
    "export default function parse(result: { stdout: string }) { return result.stdout.trim(); }\n",
  );

  const oldBundleBytes = await bundleEntry(legacyParserRunnerSource(parserModule));
  const newBundleBytes = await bundleEntry(runnerSource(parserModule, "default", "parser"));
  const oldBundleHash = await sha256Hex(oldBundleBytes);
  const newBundleHash = await sha256Hex(newBundleBytes);
  const oldBundleFile = join(exec.home, "bundles", `${oldBundleHash}.js`);
  const newBundleFile = join(exec.home, "bundles", `${newBundleHash}.js`);
  writePin(oldBundleFile, oldBundleBytes);
  writePin(newBundleFile, newBundleBytes);

  const baseCommand = commandSpec(["/bin/echo", "fixture-output"]);

  if (baseCommand.kind !== "command") {
    throw new Error("Expected command spec.");
  }

  const executor = new LocalExecutor({
    home: exec.home,
    workspace: exec.workspace,
    mode: "sandbox",
    secrets: [],
    bundlePath: (hash) => (hash === oldBundleHash ? oldBundleFile : newBundleFile),
  });

  const newResult = await run(
    executor.execute(
      exec.key,
      1,
      { ...baseCommand, parse: { bundleHash: newBundleHash, timeoutMs: 3000 } },
      new AbortController().signal,
    ),
  );

  expect(newResult).toMatchObject({ kind: "succeeded", output: "fixture-output" });

  // Under the current ABI, stdin carries { stdout, stderr, exitCode } directly, so old run(input.result, input.input) passes undefined.
  const oldResult = await run(
    executor.execute(
      exec.key,
      2,
      { ...baseCommand, parse: { bundleHash: oldBundleHash, timeoutMs: 3000 } },
      new AbortController().signal,
    ),
  );

  expect(oldResult).toMatchObject({
    kind: "failed",
    error: { code: "execution", message: expect.stringContaining("TypeError") },
  });

  // Part 2: Verify v2 and early v3 parse.input registrations block per-entry with actionable diagnosis
  // without breaking sibling migrations or listing current entries.
  const f = makeFixture();
  writePin(f.registry.bundlePath(oldBundleHash), oldBundleBytes);

  const plainGraph = loopy("v2-plain", { input: {}, run: () => null });
  const plainOriginal = { ...plainGraph, warnings: [] };
  const plainOldHash = await sha256Text(canonicalJson(plainOriginal));
  writePin(f.registry.graphPath(plainOldHash), canonicalJson(plainOriginal));
  writePin(
    join(f.projectDirectory, "v2-plain.json"),
    JSON.stringify({
      version: 2,
      slug: "v2-plain",
      scope: "project",
      graph: plainOriginal,
      revision: plainOldHash,
      bundles: [],
      source: join(f.project, "v2-plain.ts"),
      description: null,
      input: {},
      schedule: null,
      mode: "sandbox",
      secrets: [],
      savedAt: "2026-11-07T15:00:00.000Z",
    }),
  );

  const parsedCommand = defineCommand(
    {
      key: "test.parser",
      program: "echo",
      parse: "./parser.ts",
    },
    { kind: "value", type: "string" },
  );

  const parserGraph = loopy("v2-parser", { input: {}, run: () => parsedCommand() });
  const parserSource = join(f.project, "v2-parser.ts");

  const v2ParserGraph = {
    ...parserGraph,
    warnings: [],
    nodes: parserGraph.nodes.map((node) => {
      if (node.kind !== "command") {
        return node;
      }

      return {
        ...node,
        variants: undefined,
        options: { cwd: node.options.cwd, env: node.options.env, stdin: node.options.stdin },
        retry: { ...node.retry, backoff: "exponential" },
        parse: { bundleHash: oldBundleHash, input: { flags: {} } },
      };
    }),
  };

  const v2ParserHash = await sha256Text(canonicalJson(v2ParserGraph) + oldBundleHash);
  writePin(f.registry.graphPath(v2ParserHash), canonicalJson(v2ParserGraph));
  writePin(
    join(f.projectDirectory, "v2-parser.json"),
    JSON.stringify({
      version: 2,
      slug: "v2-parser",
      scope: "project",
      graph: v2ParserGraph,
      revision: v2ParserHash,
      bundles: [{ nodeId: "0:test.parser", bundleHash: oldBundleHash }],
      source: parserSource,
      description: null,
      input: {},
      schedule: null,
      mode: "sandbox",
      secrets: [],
      savedAt: "2026-11-07T15:00:00.000Z",
    }),
  );

  const applied = await run(migrateCatalog({ home: f.home, project: f.project, mode: "apply" }));

  const parserEntry = applied.entries.find((entry) => entry.slug === "v2-parser");
  expect(parserEntry?.status).toBe("blocked");

  if (parserEntry?.status === "blocked") {
    expect(parserEntry.message).toContain("0:test.parser");
    expect(parserEntry.message).toContain("parse.input");
    expect(parserEntry.message).toContain(parserSource);
    expect(parserEntry.message).toContain("loopy save");
  }

  expect(applied.entries).toMatchObject([
    { slug: "v2-parser", status: "blocked" },
    { slug: "v2-plain", status: "migrated" },
  ]);

  // Tampered parse.input graph fails hash check first rather than reporting only ABI mismatch.
  await expect(readHistoricalGraph(canonicalJson(v2ParserGraph), "0".repeat(64))).rejects.toThrow(
    "does not match its pinned revision",
  );

  // Early v3 registration with parse.input stays list-safe for current global entries and blocks per-entry.
  const v3ParserSource = join(f.project, "v3-parser.ts");

  const v3ParserGraph = {
    ...v2ParserGraph,
    name: "v3-parser",
    nodes: v2ParserGraph.nodes.map((node) =>
      node.kind === "command"
        ? {
            ...node,
            retry: { attempts: node.retry.attempts, retryOnExit: node.retry.retryOnExit },
            parse: { module: "./parser.ts", bundleHash: oldBundleHash, input: { flags: {} } },
          }
        : node,
    ),
  };

  const v3ParserHash = await sha256Text(canonicalJson(v3ParserGraph) + oldBundleHash);
  writePin(f.registry.graphPath(v3ParserHash), canonicalJson(v3ParserGraph));
  writePin(
    join(f.registry.globalDirectory, "v3-parser.json"),
    JSON.stringify({
      version: 3,
      slug: "v3-parser",
      graph: v3ParserGraph,
      revision: v3ParserHash,
      bundles: [{ nodeId: "0:test.parser", bundleHash: oldBundleHash }],
      source: v3ParserSource,
      savedAt: "2026-11-08T13:00:00.000Z",
    }),
  );

  expect((await run(f.registry.list())).map((entry) => entry.slug)).toEqual(["v2-plain"]);

  const globalPreview = await run(migrateCatalog({ home: f.home, mode: "preview" }));
  expect(globalPreview.entries).toMatchObject([
    { slug: "v2-plain", status: "unchanged" },
    {
      slug: "v3-parser",
      status: "blocked",
      message: expect.stringContaining("parse.input"),
    },
  ]);
});

test("corrupt non-legacy version 3 entry still fails catalog reads instead of being hidden", async () => {
  const f = makeFixture();
  await run(saveCompiled(f.registry, await compiledBody("current", join(f.project, "current.ts"))));
  writePin(join(f.registry.globalDirectory, "broken.json"), JSON.stringify({ version: 3 }));

  await expect(run(f.registry.get("broken"))).rejects.toMatchObject({ _tag: "RegistryError" });
  await expect(run(f.registry.list())).rejects.toMatchObject({ _tag: "RegistryError" });
});
