import { constants, Database } from "bun:sqlite";
import { realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { errnoCode } from "@loopy/core";

const OPEN_FLAGS =
  constants.SQLITE_OPEN_CREATE | constants.SQLITE_OPEN_READWRITE | constants.SQLITE_OPEN_NOFOLLOW;

/** The file stays empty and keeps its identity. SQLite releases its write lock on close or exit. */
export function tryFileLock(path: string): (() => void) | null {
  const file = join(realpathSync(dirname(path)), basename(path));
  const db = new Database(file, OPEN_FLAGS);

  try {
    db.run("BEGIN IMMEDIATE");
  } catch (error) {
    db.close();

    if (errnoCode(error) === "SQLITE_BUSY") {
      return null;
    }

    throw error;
  }

  return () => db.close();
}

export function acquireFileLock(path: string, holder: string): () => void {
  const release = tryFileLock(path);

  if (release === null) {
    throw new Error(`Another ${holder} holds '${path}'. Retry when it finishes.`);
  }

  return release;
}
