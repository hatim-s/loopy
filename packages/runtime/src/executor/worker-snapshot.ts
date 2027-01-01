import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ExecutorError } from "@loopy/core";
import { Effect } from "effect";
import { publishExclusive } from "../os";

// The installed CLI bundles this module into cli/src/index.js. The local API loads it in place.
const sourceCheckout = import.meta.path.endsWith(".ts");

const worker = import.meta.path.endsWith("/index.js")
  ? "../../runtime/src/executor/worker.js"
  : "./worker.js";

export const LIVE_WORKER = fileURLToPath(
  new URL(sourceCheckout ? "./worker.ts" : worker, import.meta.url),
);

const failed = (cause: unknown) => new ExecutorError({ operation: "execute", cause });

async function workerBytes() {
  if (!sourceCheckout) {
    return Bun.file(LIVE_WORKER).bytes();
  }

  const { outputs } = await Bun.build({ entrypoints: [LIVE_WORKER], target: "bun", minify: true });
  const [bundle] = outputs;

  if (!bundle || outputs.length !== 1) {
    throw new Error("Cannot bundle the step worker. Reinstall Loopy and start the daemon again.");
  }

  return new Uint8Array(await bundle.arrayBuffer());
}

/** Pin the worker for this daemon even if the package is upgraded while it runs. */
export const snapshotWorker = (home: string) =>
  Effect.gen(function* () {
    const source = yield* Effect.tryPromise({ try: workerBytes, catch: failed });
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
