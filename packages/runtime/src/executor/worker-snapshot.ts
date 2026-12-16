import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ExecutorError } from "@loopy/core";
import { Effect } from "effect";
import { publishExclusive } from "../os";

/** The worker module this install ships. A daemon spawns its snapshot instead. */
export const LIVE_WORKER = fileURLToPath(
  new URL(import.meta.url.endsWith(".ts") ? "./worker.ts" : "./worker.js", import.meta.url),
);

const failed = (cause: unknown) => new ExecutorError({ operation: "execute", cause });

/**
 * Bundles the worker and its dependencies into one file under the home, named by its hash.
 * A daemon spawns this copy for every attempt, so a package upgrade on disk cannot change the
 * worker under a daemon that is still running the old version.
 */
export const snapshotWorker = (home: string) =>
  Effect.gen(function* () {
    const build = yield* Effect.tryPromise({
      try: () => Bun.build({ entrypoints: [LIVE_WORKER], target: "bun" }),
      catch: failed,
    });

    const [output] = build.outputs;

    if (!build.success || output === undefined) {
      return yield* Effect.fail(
        failed(
          new Error(
            `Cannot bundle the step worker: ${build.logs.map(String).join("\n")} Reinstall Loopy and start the daemon again.`,
          ),
        ),
      );
    }

    const source = yield* Effect.tryPromise({ try: () => output.text(), catch: failed });
    const hash = new Bun.CryptoHasher("sha256").update(source).digest("hex");
    const directory = join(home, "workers");
    const path = join(directory, `${hash}.js`);

    // An existing file with this name holds the same bytes, so another daemon's copy is reused.
    yield* Effect.try({
      try: () => {
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        publishExclusive(path, source, 0o600);
      },
      catch: failed,
    });

    return path;
  });
