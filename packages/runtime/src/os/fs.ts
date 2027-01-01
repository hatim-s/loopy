import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { errnoCode } from "@loopy/core";

export function canonicalPath(path: string): string {
  return canonical(resolve(path), new Set());
}

function canonical(absolute: string, links: Set<string>): string {
  try {
    return realpathSync(absolute);
  } catch (error) {
    if (errnoCode(error) !== "ENOENT" || dirname(absolute) === absolute) {
      throw error;
    }

    if (lstatSync(absolute, { throwIfNoEntry: false })?.isSymbolicLink()) {
      if (links.has(absolute)) {
        throw new Error(`Cannot resolve circular symbolic link '${absolute}'.`);
      }

      links.add(absolute);

      return canonical(resolve(dirname(absolute), readlinkSync(absolute)), links);
    }

    return join(canonical(dirname(absolute), links), basename(absolute));
  }
}

/** Makes completed renames, links and unlinks in a directory survive a crash. */
export function syncDirectory(directory: string): void {
  const fd = openSync(directory, constants.O_RDONLY);

  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Stage complete, synced bytes beside the destination. Only the creator may clean up the file. */
function stageFile(file: string, contents: string | Uint8Array, mode: number) {
  const path = join(dirname(file), `.${crypto.randomUUID()}.tmp`);

  const fd = openSync(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    mode,
  );

  try {
    try {
      writeFileSync(fd, contents);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    rmSync(path, { force: true });
    throw error;
  }

  return path;
}

/** Replaces a file through a sibling temp file, so a reader sees the old or the new content. */
export function writeFileAtomically(
  file: string,
  contents: string | Uint8Array,
  mode: number,
): void {
  const temporary = stageFile(file, contents, mode);

  try {
    renameSync(temporary, file);
  } catch (cause) {
    rmSync(temporary, { force: true });
    throw cause;
  }

  chmodSync(file, mode);
  syncDirectory(dirname(file));
}

/**
 * Publishes complete bytes at a path that must not exist yet. A hard link is atomic and exclusive,
 * so a reader never sees a partial file. Returns false when another writer published first.
 */
export function publishExclusive(
  path: string,
  contents: string | Uint8Array,
  mode: number,
): boolean {
  // Skip staging an existing pin. The link still decides concurrent races.
  if (lstatSync(path, { throwIfNoEntry: false })) {
    return false;
  }

  const temporary = stageFile(path, contents, mode);

  try {
    linkSync(temporary, path);
  } catch (error) {
    if (errnoCode(error) === "EEXIST") {
      return false;
    }

    throw error;
  } finally {
    rmSync(temporary, { force: true });
  }

  syncDirectory(dirname(path));

  return true;
}

/** Reads a regular file of at most `limit` bytes without following a symlink. Missing is null. */
export function readRegularFile(path: string, limit: number) {
  let fd: number;

  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (errnoCode(error) === "ENOENT") {
      return null;
    }

    throw error;
  }

  try {
    const stats = fstatSync(fd);

    if (!stats.isFile() || stats.size > limit) {
      throw new Error(`'${path}' must be a regular file of at most ${limit} bytes.`);
    }

    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** EPERM means the process exists under another user, so only ESRCH proves it is gone. */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);

    return true;
  } catch (error) {
    if (errnoCode(error) === "ESRCH") {
      return false;
    }

    if (errnoCode(error) === "EPERM") {
      return true;
    }

    throw error;
  }
}
