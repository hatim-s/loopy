import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
} from "node:fs";
import { errnoCode } from "@loopy/core";
import { decodeVaultFile } from "./secret-vault";

function assertOwned(stats: ReturnType<typeof fstatSync>, label: string): void {
  if (process.getuid && stats.uid !== process.getuid()) {
    throw new Error(`${label} must be owned by the current user.`);
  }
}

type PrivateDirectory = { create: boolean; repair: boolean; label: string };

/** Checks that a directory belongs to the current user and, with repair, narrows it to 0700. */
export function privateDirectoryExists(
  directory: string,
  { create, repair, label }: PrivateDirectory,
) {
  if (create) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  }

  const entry = lstatSync(directory, { throwIfNoEntry: false });

  if (entry === undefined) {
    return false;
  }

  if (!entry.isDirectory()) {
    throw new Error(`${label} must be a real directory.`);
  }

  assertOwned(entry, label);

  if (repair && (entry.mode & 0o7777) !== 0o700) {
    const fd = openSync(
      directory,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );

    try {
      assertOwned(fstatSync(fd), label);
      fchmodSync(fd, 0o700);
    } finally {
      closeSync(fd);
    }
  }

  return true;
}

/**
 * Narrows a regular file the current user owns to 0600, creating it empty when asked.
 * A file that does not exist and was not to be created is left absent.
 */
export function restrictPrivateFile(file: string, { create }: { create: boolean }) {
  let fd: number;

  try {
    fd = openSync(
      file,
      constants.O_RDONLY |
        constants.O_NOFOLLOW |
        constants.O_NONBLOCK |
        (create ? constants.O_CREAT : 0),
      0o600,
    );
  } catch (error) {
    if (!create && errnoCode(error) === "ENOENT") {
      return;
    }

    throw error;
  }

  try {
    const stats = fstatSync(fd);

    if (!stats.isFile()) {
      throw new Error(`${file} must be a regular file.`);
    }

    assertOwned(stats, file);

    if ((stats.mode & 0o7777) !== 0o600) {
      fchmodSync(fd, 0o600);
    }
  } finally {
    closeSync(fd);
  }
}

function openFile(file: string) {
  try {
    return openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (errnoCode(error) === "ENOENT") {
      return undefined;
    }

    throw new Error("Cannot open the secret store. Check that it is a regular file you can read.");
  }
}

export function readSecretFile(file: string, repair: boolean) {
  const fd = openFile(file);

  if (fd === undefined) {
    return undefined;
  }

  try {
    const stats = fstatSync(fd);

    if (!stats.isFile() || stats.nlink !== 1) {
      throw new Error("The secret store must be a regular file with no hard links.");
    }

    assertOwned(stats, "The secret store");

    if (repair && (stats.mode & 0o7777) !== 0o600) {
      fchmodSync(fd, 0o600);
    }

    const bytes = readFileSync(fd);
    let text: string;

    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new Error("The secret store contains invalid UTF-8.");
    }

    return {
      contents: decodeVaultFile(text),
      updatedAt: stats.mtime.toISOString(),
    };
  } finally {
    closeSync(fd);
  }
}
