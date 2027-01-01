import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempDisposableSync,
  realpathSync,
  renameSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  decodeJson,
  graphSchema,
  MAX_SOURCE_JSON_BYTES,
  type SavedLoopy,
  sourceArtifactSchema,
} from "@loopy/contract";
import { validateCompiled } from "@loopy/contract/server";
import { canonicalJson, graphBundles } from "@loopy/core";
import { migrateCatalog } from "@loopy/runtime/local";
import { Effect } from "effect";
import { openArtifactBucket, readWorkspaces, requireDirectory } from "./persistence";

type ReadObject = ReturnType<typeof openArtifactBucket>;

type Workspace = ReturnType<typeof readWorkspaces>[number];

const decodeGraph = decodeJson(graphSchema);

const decodeSource = decodeJson(sourceArtifactSchema);

function writePrivate(file: string, contents: string | Uint8Array) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, contents, { flag: "wx", mode: 0o600 });
}

function required(read: ReadObject, key: string, limit: number) {
  const bytes = read(key, limit);

  if (bytes === null) {
    throw new Error(`Published R2 object '${key}' is missing.`);
  }

  return bytes;
}

function inDirectory(parent: string, path: string): boolean {
  const remainder = relative(parent, path);

  return remainder !== ".." && !remainder.startsWith(`..${sep}`) && !isAbsolute(remainder);
}

async function exportDefinitions(home: string, workspace: Workspace, read: ReadObject) {
  const prefix = `workspaces/${encodeURIComponent(workspace.name)}/`;

  for (const { slug, source, revision, savedAt } of workspace.definitions) {
    const graphKey = `graphs/${revision}.json`;

    const graph = decodeGraph(required(read, prefix + graphKey, 1024 * 1024).toString("utf8"));

    const bundles = graphBundles(graph);
    const sourceKey = `sources/${slug}/${revision}.json`;
    const capture = read(prefix + sourceKey, MAX_SOURCE_JSON_BYTES);
    const sourceArtifact = capture === null ? undefined : decodeSource(capture.toString("utf8"));

    const bytesByHash = new Map<string, Uint8Array<ArrayBuffer>>();

    const compiled = bundles.map((bundle) => {
      const key = `${prefix}bundles/${bundle.bundleHash}.js`;

      const bytes =
        bytesByHash.get(bundle.bundleHash) ?? new Uint8Array(required(read, key, 8 * 1024 * 1024));

      bytesByHash.set(bundle.bundleHash, bytes);

      return { ...bundle, bytes };
    });

    await Effect.runPromise(
      validateCompiled({
        graph,
        revision,
        bundles: compiled,
        source: { path: source, workspace: dirname(source) },
        sourceArtifact,
        replace: false,
      }),
    );

    for (const [hash, bytes] of bytesByHash) {
      const path = join(home, "bundles", `${hash}.js`);

      if (!existsSync(path)) {
        writePrivate(path, bytes);
      }
    }

    writePrivate(join(home, graphKey), canonicalJson(graph));

    if (sourceArtifact !== undefined) {
      writePrivate(join(home, sourceKey), canonicalJson(sourceArtifact));
    }

    const entry: SavedLoopy = { version: 3, slug, source, graph, revision, savedAt, bundles };
    writePrivate(join(home, "loopies", `${slug}.json`), `${JSON.stringify(entry, null, 2)}\n`);
  }
}

async function finishWorkspace(home: string, workspace: Workspace) {
  writePrivate(
    join(home, "schedules-export.json"),
    `${JSON.stringify(workspace.schedules, null, 2)}\n`,
  );

  const report = await Effect.runPromise(migrateCatalog({ home, mode: "preview" }));

  if (report.entries.length !== workspace.definitions.length) {
    throw new Error(`The catalog for '${workspace.name}' has an unexpected registration count.`);
  }

  for (const entry of report.entries) {
    if (entry.status !== "unchanged") {
      const detail = "message" in entry ? entry.message : entry.status;

      throw new Error(
        `Catalog verification failed for '${workspace.name}/${entry.slug}': ${detail}`,
      );
    }
  }

  return {
    workspace: workspace.name,
    definitions: workspace.definitions.length,
    schedules: workspace.schedules.length,
  };
}

async function exportCloud(persistence: string, destination: string) {
  const input = realpathSync(persistence);
  const statePath = join(input, "v3");

  const state = requireDirectory(
    statePath,
    `Pass the retired Wrangler --persist-to directory containing '${statePath}'.`,
  );

  const path = resolve(destination);
  const parent = realpathSync(dirname(path));
  const output = join(parent, basename(path));

  if (inDirectory(input, output) || lstatSync(output, { throwIfNoEntry: false }) !== undefined) {
    throw new Error("Choose a new output directory outside the old persistence directory.");
  }

  const workspaces = readWorkspaces(state);

  if (workspaces.length === 0) {
    throw new Error("No workspaces with saved definitions or schedules were found.");
  }

  using stage = mkdtempDisposableSync(join(parent, ".loopy-cloud-export-"));
  using scope = new DisposableStack();
  const summaries = [];
  let read: ReadObject | undefined;

  for (const workspace of workspaces) {
    const home = join(stage.path, workspace.name);

    if (workspace.definitions.length > 0) {
      // All definitions share one R2 snapshot. Schedule-only exports need no bucket.
      read ??= openArtifactBucket(state, scope);
      await exportDefinitions(home, workspace, read);
    }

    summaries.push(await finishWorkspace(home, workspace));
  }

  mkdirSync(output, { mode: 0o700 });

  try {
    renameSync(stage.path, join(output, "workspaces"));
  } catch (error) {
    rmdirSync(output);
    throw error;
  }

  process.stdout.write(`${JSON.stringify({ output, workspaces: summaries }, null, 2)}\n`);
}

const [persistence, destination, ...extra] = Bun.argv.slice(2);

if (persistence === undefined || destination === undefined || extra.length > 0) {
  throw new Error(
    "Usage: bun --no-env-file tools/migration/export-cloud.ts <persist-to directory> <new output directory>",
  );
}

await exportCloud(persistence, destination);
