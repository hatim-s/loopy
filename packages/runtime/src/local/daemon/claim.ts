import { join } from "node:path";
import { Effect } from "effect";
import { tryPidLock } from "../../os";
import { LocalDaemonError } from "./error";

const CLAIM_GRACE_MS = 1_000;

const CLAIM_RETRY_MS = 20;

const startFailed = (cause: unknown) =>
  new LocalDaemonError({ operation: "start", reason: "failed", cause });

/**
 * Takes the home lock for a starting daemon and returns its release. Reading discovery holds that
 * lock for an instant, and so does a stopping daemon after it removes its marker. Neither names a
 * live holder, so an unnamed holder gets a moment to let go. A daemon that names itself is refused
 * at once.
 */
export const claimDaemonHome = (home: string) =>
  Effect.gen(function* () {
    const attempt = Effect.try({
      try: () => tryPidLock(join(home, "daemon.lock")),
      catch: startFailed,
    });

    let lock = yield* attempt;

    for (
      let waited = 0;
      lock.kind === "starting" && waited < CLAIM_GRACE_MS;
      waited += CLAIM_RETRY_MS
    ) {
      yield* Effect.sleep(CLAIM_RETRY_MS);
      lock = yield* attempt;
    }

    if (lock.kind === "acquired") {
      return lock.release;
    }

    return yield* Effect.fail(
      startFailed(
        new Error(
          lock.kind === "held"
            ? `A daemon is already running for this home (PID ${lock.pid}). Use loopy ui to open it.`
            : "Another daemon is starting for this home. Use loopy ui to open it.",
        ),
      ),
    );
  });
