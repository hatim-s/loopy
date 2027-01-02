import { lstatSync, mkdirSync, readdirSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { boundaryOptions, LOCAL_MAX_REQUEST_BYTES, savedLoopySchema } from "@loopy/contract";
import { canonicalJson, errnoCode, isRecord, validateSlug } from "@loopy/core";
import { Result, Schema } from "effect";
import { acquireFileLock, publishExclusive, readRegularFile } from "../os";
import { decodeLegacyV3Registration } from "./legacy-catalog";

export function registrationPath(directory: string, slug: string): string {
  validateSlug(slug);

  return join(directory, `${slug}.json`);
}

export function registrationNames(directory: string): string[] {
  try {
    return readdirSync(directory)
      .filter((name) => name.endsWith(".json"))
      .map((name) => name.slice(0, -".json".length))
      .sort();
  } catch (error) {
    if (errnoCode(error) === "ENOENT") {
      return [];
    }

    throw error;
  }
}

export function readCatalogText(file: string): string | null {
  return readRegularFile(file, LOCAL_MAX_REQUEST_BYTES)?.toString("utf8") ?? null;
}

/** Saves replace files atomically. Also detect edits in place and never reuse a symlink. */
export function catalogVersion(file: string) {
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });

  return stat?.isFile() && stat.size <= 1_048_576n
    ? `${file}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
    : undefined;
}

export function acquireCatalogLock(file: string) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });

  return acquireFileLock(`${file}.lock.sqlite`, "catalog write");
}

export function withCatalogLock<A>(file: string, work: () => A): A {
  const release = acquireCatalogLock(file);

  try {
    return work();
  } finally {
    release();
  }
}

function migrationRequired(file: string) {
  return new Error(
    `Registry entry '${file}' uses an old or invalid format. Run loopy catalog migrate to diagnose it. For a project entry, pass --project <directory>.`,
  );
}

const decodeCurrent = Schema.decodeUnknownResult(savedLoopySchema, boundaryOptions);

const isVersion = Schema.is(Schema.Int);

export function validateRegistrationIdentity(
  file: string,
  entry: { slug: string; source: string; graph: { name: string } },
): void {
  const slug = basename(file, ".json");
  validateSlug(entry.slug);

  if (entry.slug !== slug || entry.graph.name !== slug || !isAbsolute(entry.source)) {
    throw new Error(
      `Registry entry '${file}' must match its filename and graph name and have an absolute source path.`,
    );
  }
}

export function decodeRegistration(file: string, text: string) {
  const raw: unknown = JSON.parse(text);

  if (!isRecord(raw)) {
    throw migrationRequired(file);
  }

  const legacy = () =>
    ({
      kind: "legacy",
      version: isVersion(raw.version) ? raw.version : null,
      raw,
    }) as const;

  if (raw.version !== 3) {
    return legacy();
  }

  const decoded = decodeCurrent(raw);

  if (Result.isFailure(decoded)) {
    // Early version 3 registrations (such as graphs with warnings: []) stay list-safe for migration.
    if (Result.isSuccess(decodeLegacyV3Registration(raw))) {
      return legacy();
    }

    throw decoded.failure;
  }

  const entry = decoded.success;
  validateRegistrationIdentity(file, entry);

  return { kind: "current", entry } as const;
}

export function readRegistration(file: string) {
  const text = readCatalogText(file);

  return text === null ? null : decodeRegistration(file, text);
}

export function readDefinition(file: string) {
  const registration = readRegistration(file);

  if (registration?.kind === "legacy") {
    throw migrationRequired(file);
  }

  return registration?.entry ?? null;
}

export function graphPin(file: string, expected: string) {
  const contents = readCatalogText(file);

  if (
    contents !== null &&
    contents !== expected &&
    canonicalJson(JSON.parse(contents)) !== expected
  ) {
    throw new Error(
      `Graph pin '${file}' disagrees with the saved graph. Recover it from a backup.`,
    );
  }

  return contents !== null;
}

export function storeGraphPin(file: string, contents: string) {
  if (!graphPin(file, contents)) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });

    if (!publishExclusive(file, contents, 0o600)) {
      graphPin(file, contents);
    }
  }
}
