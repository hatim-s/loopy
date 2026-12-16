import { Database } from "bun:sqlite";
import { createHash, createHmac } from "node:crypto";
import { copyFileSync, lstatSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { decodeBoundary, isoDateTime, savedLoopySchema } from "@loopy/contract";
import { jsonSchema, scheduleSchema, struct, validateSlug } from "@loopy/core";
import { readRegularFile } from "@loopy/runtime/os";
import { Schema } from "effect";

const workspace = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,62}$/));

const { slug, revision, source } = savedLoopySchema.fields;

const definitionRows = decodeBoundary(
  Schema.Array(struct({ workspace, slug, revision, source, savedAt: isoDateTime })),
);

const scheduleRows = decodeBoundary(
  Schema.Array(
    struct({
      ...scheduleSchema.fields,
      workspace,
      input: Schema.fromJsonString(jsonSchema),
      enabled: Schema.Literals([0, 1]),
      lastFireKey: Schema.NullOr(Schema.String),
    }),
  ),
);

const blobRow = decodeBoundary(
  struct({
    // This version stores single-PUT blobs under lowercase hexadecimal IDs.
    blob: Schema.String.check(Schema.isPattern(/^[a-f0-9]+$/)),
    size: Schema.Int,
  }),
);

export function requireDirectory(path: string, message?: string) {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(message ?? `Expected a Miniflare persistence directory at '${path}'.`);
  }

  return path;
}

function copyDatabaseFile(path: string, to: string, optional: boolean) {
  const stats = lstatSync(path, { throwIfNoEntry: false });

  if (stats === undefined && optional) {
    return;
  }

  if (!stats?.isFile()) {
    throw new Error(`Expected a regular Miniflare database file at '${path}'.`);
  }

  copyFileSync(path, to);
}

async function readSnapshot<A>(file: string, read: (database: Database) => A | Promise<A>) {
  const directory = mkdtempSync(join(tmpdir(), "loopy-cloud-sql-"));
  const snapshot = join(directory, basename(file));

  try {
    // SQLite may write a shared-memory file when it opens a WAL, even in read-only mode.
    copyDatabaseFile(file, snapshot, false);
    copyDatabaseFile(`${file}-wal`, `${snapshot}-wal`, true);

    const database = new Database(snapshot, { readonly: true });

    try {
      return await read(database);
    } finally {
      database.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

// Miniflare 4.20260730.0 uses this name-derived workerd ID for local SQLite filenames.
function objectId(namespace: string, name: string): string {
  const key = createHash("sha256").update(namespace).digest();
  const id = createHmac("sha256", key).update(name).digest().subarray(0, 16);
  const signature = createHmac("sha256", key).update(id).digest().subarray(0, 16);

  return Buffer.concat([id, signature]).toString("hex");
}

async function readWorkspace(directory: string, file: string) {
  return readSnapshot(join(directory, file), (database) => {
    const definitions = definitionRows(
      database
        .query(
          "SELECT workspace, slug, revision, source, saved_at AS savedAt FROM artifact_definitions ORDER BY slug",
        )
        .all(),
    );

    const schedules = scheduleRows(
      database
        .query(`SELECT workspace, slug, cron, tz, input_json AS input, enabled,
                       last_fire_key AS lastFireKey, next_fire_at AS nextFireAt, version
                FROM schedules ORDER BY slug`)
        .all(),
    );

    const records = [...definitions, ...schedules];
    const first = records[0];

    if (first === undefined) {
      return null;
    }

    const { workspace: name } = first;

    if (
      file !== `${objectId(basename(directory), name)}.sqlite` ||
      records.some((record) => record.workspace !== name)
    ) {
      throw new Error(
        `Workspace rows do not match the Durable Object identity at '${directory}/${file}'.`,
      );
    }

    for (const record of records) {
      validateSlug(record.slug);
    }

    return {
      name,
      definitions,
      schedules: schedules.map((schedule) => ({ ...schedule, enabled: schedule.enabled === 1 })),
    };
  });
}

export async function readWorkspaces(state: string) {
  const storage = requireDirectory(join(state, "do"));
  const workspaces = new Map<string, NonNullable<Awaited<ReturnType<typeof readWorkspace>>>>();

  for (const entry of readdirSync(storage, { withFileTypes: true })) {
    if (!entry.name.endsWith("-Workspace")) {
      continue;
    }

    const directory = requireDirectory(join(storage, entry.name));

    for (const file of readdirSync(directory).filter((name) =>
      /^[a-f0-9]{64}\.sqlite$/.test(name),
    )) {
      const workspace = await readWorkspace(directory, file);

      if (workspace !== null) {
        if (workspaces.has(workspace.name)) {
          throw new Error(
            `Found workspace '${workspace.name}' in multiple Durable Object databases.`,
          );
        }

        workspaces.set(workspace.name, workspace);
      }
    }
  }

  return [...workspaces.values()].sort((left, right) => left.name.localeCompare(right.name));
}

const artifactBucket = "loopy-phase1-artifacts-local";

const r2Namespace = "miniflare-R2BucketObject";

type ReadObject = (key: string, limit: number) => Buffer | null;

export function readArtifactBucket<A>(state: string, read: (object: ReadObject) => Promise<A>) {
  const r2 = requireDirectory(join(state, "r2"));
  const metadata = requireDirectory(join(r2, r2Namespace));
  const blobs = requireDirectory(join(requireDirectory(join(r2, artifactBucket)), "blobs"));

  return readSnapshot(
    join(metadata, `${objectId(r2Namespace, artifactBucket)}.sqlite`),
    (database) => {
      const find = database.query("SELECT blob_id AS blob, size FROM _mf_objects WHERE key = ?");

      return read((key, limit) => {
        const row = find.get(key);

        if (row === null) {
          return null;
        }

        const { blob, size } = blobRow(row);
        const bytes = readRegularFile(join(blobs, blob), limit);

        if (bytes === null || bytes.length !== size) {
          throw new Error(`Miniflare blob for '${key}' is missing or has the wrong size.`);
        }

        return bytes;
      });
    },
  );
}
