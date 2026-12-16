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

export type PidLockState =
  | { readonly kind: "free" }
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

type Held = { readonly kind: "held"; readonly pid: number };

// Another process holds the OS lock. Its marker names it once written; until then it is starting.
function busyState(path: string): Held | { readonly kind: "starting" } {
  const owner = lockOwner(path);

  return owner !== null && processAlive(owner.pid)
    ? { kind: "held", pid: owner.pid }
    : { kind: "starting" };
}

// The OS lock is free. Older versions never took it, so honor their live markers. A marker
// written by this version is stale once the OS lock is available.
function legacyHolder(path: string): Held | undefined {
  const owner = lockOwner(path);

  return owner !== null && owner.format !== OS_LOCK && processAlive(owner.pid)
    ? { kind: "held", pid: owner.pid }
    : undefined;
}

/**
 * Reports who holds a pid lock without claiming it. When the lock is free, `whileFree` runs
 * under the OS lock, so no owner can claim it until `whileFree` returns.
 */
export function probePidLock(path: string, whileFree: () => void = () => {}): PidLockState {
  const unlock = tryFileLock(`${path}.sqlite`);

  if (unlock === null) {
    return busyState(path);
  }

  try {
    const legacy = legacyHolder(path);

    if (legacy !== undefined) {
      return legacy;
    }

    whileFree();

    return { kind: "free" };
  } finally {
    unlock();
  }
}

/** Holds the OS lock through shutdown. */
export function tryPidLock(path: string): PidLockAttempt {
  const unlock = tryFileLock(`${path}.sqlite`);

  if (unlock === null) {
    return busyState(path);
  }

  let acquired = false;

  try {
    const legacy = legacyHolder(path);

    if (legacy !== undefined) {
      return legacy;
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
      unlock();
    }
  }
}
