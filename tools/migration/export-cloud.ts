import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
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
import { readArtifactBucket, readWorkspaces } from "./persistence";

type Workspace = Awaited<ReturnType<typeof readWorkspaces>>[number];

const decodeGraph = decodeJson(graphSchema);

const decodeSource = decodeJson(sourceArtifactSchema);

function writePrivate(file: string, contents: string | Uint8Array) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, contents, { flag: "wx", mode: 0o600 });
}

function required(bytes: Buffer | null, key: string): Buffer {
  if (bytes === null) {
    throw new Error(`Published R2 object '${key}' is missing.`);
  }

  return bytes;
}

function inDirectory(parent: string, path: string): boolean {
  const remainder = relative(parent, path);

  return remainder !== ".." && !remainder.startsWith(`..${sep}`) && !isAbsolute(remainder);
}

async function exportDefinitions(home: string, state: string, workspace: Workspace) {
  const prefix = `workspaces/${encodeURIComponent(workspace.name)}/`;

  await readArtifactBucket(state, async (read) => {
    for (const { slug, source, revision, savedAt } of workspace.definitions) {
      const graphKey = `graphs/${revision}.json`;

      const graph = decodeGraph(
        required(read(prefix + graphKey, 1024 * 1024), prefix + graphKey).toString("utf8"),
      );

      const bundles = graphBundles(graph);
      const sourceKey = `sources/${slug}/${revision}.json`;
      const capture = read(prefix + sourceKey, MAX_SOURCE_JSON_BYTES);
      const sourceArtifact = capture === null ? undefined : decodeSource(capture.toString("utf8"));

      const bytes = bundles.map((bundle) => {
        const key = `${prefix}bundles/${bundle.bundleHash}.js`;

        return { ...bundle, bytes: new Uint8Array(required(read(key, 8 * 1024 * 1024), key)) };
      });

      await Effect.runPromise(
        validateCompiled({
          graph,
          revision,
          bundles: bytes,
          source: { path: source, workspace: dirname(source) },
          sourceArtifact,
          replace: false,
        }),
      );

      for (const bundle of bytes) {
        const path = join(home, "bundles", `${bundle.bundleHash}.js`);

        if (!existsSync(path)) {
          writePrivate(path, bundle.bytes);
        }
      }

      writePrivate(join(home, graphKey), canonicalJson(graph));

      if (sourceArtifact !== undefined) {
        writePrivate(join(home, sourceKey), canonicalJson(sourceArtifact));
      }

      const entry: SavedLoopy = { version: 3, slug, source, graph, revision, savedAt, bundles };
      writePrivate(join(home, "loopies", `${slug}.json`), `${JSON.stringify(entry, null, 2)}\n`);
    }
  });
}

async function exportWorkspace(home: string, state: string, workspace: Workspace) {
  if (workspace.definitions.length > 0) {
    await exportDefinitions(home, state, workspace);
  }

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
  const state = join(input, "v3");

  if (!lstatSync(state, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`Pass the retired Wrangler --persist-to directory containing '${state}'.`);
  }

  const path = resolve(destination);
  const parent = realpathSync(dirname(path));
  const output = join(parent, basename(path));

  if (inDirectory(input, output) || lstatSync(output, { throwIfNoEntry: false }) !== undefined) {
    throw new Error("Choose a new output directory outside the old persistence directory.");
  }

  const workspaces = await readWorkspaces(state);

  if (workspaces.length === 0) {
    throw new Error("No workspaces with saved definitions or schedules were found.");
  }

  const stage = mkdtempSync(join(parent, ".loopy-cloud-export-"));

  try {
    const summaries = [];

    for (const workspace of workspaces) {
      const home = join(stage, workspace.name);
      summaries.push(await exportWorkspace(home, state, workspace));
    }

    mkdirSync(output, { mode: 0o700 });

    try {
      // Publish the entire batch after every workspace has passed offline catalog validation.
      renameSync(stage, join(output, "workspaces"));
    } catch (error) {
      rmdirSync(output);
      throw error;
    }

    process.stdout.write(`${JSON.stringify({ output, workspaces: summaries }, null, 2)}\n`);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

const [persistence, destination, ...extra] = Bun.argv.slice(2);

if (persistence === undefined || destination === undefined || extra.length > 0) {
  throw new Error(
    "Usage: bun --no-env-file tools/migration/export-cloud.ts <persist-to directory> <new output directory>",
  );
}

await exportCloud(persistence, destination);
