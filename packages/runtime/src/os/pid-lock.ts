import { rmSync } from "node:fs";
import { dirname } from "node:path";
import { tryFileLock } from "./file-lock";
import { processAlive, readRegularFile, syncDirectory, writeFileAtomically } from "./fs";

const LOCK_BYTES = 1024;

const OS_LOCK = "os-lock";

export type PidLockAttempt =
  | { readonly kind: "acquired"; readonly release: () => void }
  | { readonly kind: "held"; readonly pid: number }
  | { readonly kind: "starting" };

function lockOwner(path: string) {
  const bytes = readRegularFile(path, LOCK_BYTES);

  if (bytes === null) {
    return null;
  }

  const [pid = "", nonce = "", format] = bytes.toString("utf8").split(" ");

  if (!/^[1-9]\d*$/.test(pid) || !nonce) {
    throw new Error(`Lock file '${path}' is malformed. Inspect it before removing it.`);
  }

  return { pid: Number(pid), nonce, format };
}

/**
 * Holds the OS lock through shutdown. Keep the PID file readable by older versions and honor
 * their live owners. Once the OS lock is available, a marker written by this version is stale.
 */
export function tryPidLock(path: string): PidLockAttempt {
  const unlock = tryFileLock(`${path}.sqlite`);
  let acquired = false;

  try {
    const owner = lockOwner(path);

    if (
      owner !== null &&
      (unlock === null || owner.format !== OS_LOCK) &&
      processAlive(owner.pid)
    ) {
      return { kind: "held", pid: owner.pid };
    }

    if (unlock === null) {
      return { kind: "starting" };
    }

    const nonce = crypto.randomUUID();
    writeFileAtomically(path, `${process.pid} ${nonce} ${OS_LOCK}`, 0o600);
    acquired = true;

    return {
      kind: "acquired",
      release: () => {
        try {
          if (lockOwner(path)?.nonce !== nonce) {
            throw new Error(
              `Lock '${path}' changed owner. Leave it intact and inspect its directory.`,
            );
          }

          rmSync(path);
          syncDirectory(dirname(path));
        } finally {
          unlock();
        }
      },
    };
  } finally {
    if (!acquired) {
      unlock?.();
    }
  }
}
