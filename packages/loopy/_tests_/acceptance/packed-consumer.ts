// package.ts copies this file into the packed consumer, which imports only public entries.
import { rm } from "node:fs/promises";
import { join } from "node:path";
import {
  localDaemon,
  makeLocalService,
  openRunStore,
  readDaemonFile,
} from "@hatimcodes/loopy/local";
import { Effect, Schedule, Schema } from "effect";

const [home, cwd] = Schema.decodeUnknownSync(Schema.Tuple([Schema.String, Schema.String]))(
  process.argv.slice(2),
);

const installed = join(cwd, "node_modules/@hatimcodes/loopy");

const cliPath = join(installed, "dist/cli/src/index.js");

// The packed CLI refuses a daemon that publishes any other version.
const { version } = Schema.decodeUnknownSync(Schema.Struct({ version: Schema.String }))(
  await Bun.file(join(installed, "package.json")).json(),
);

/** Runs the packed CLI against this home and returns its stdout, failing on a nonzero exit. */
async function packedCli(args: string[], workspace = cwd) {
  const child = Bun.spawn([process.execPath, "--no-env-file", cliPath, "--home", home, ...args], {
    cwd: workspace,
    stdout: "pipe",
    stderr: "pipe",
  });

  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);

  if (exit !== 0) {
    throw new Error(`Packed CLI ${args[0]} exited ${exit}: ${(stderr || stdout).slice(-2048)}`);
  }

  return stdout;
}

const assertDashboardServed = async (url: string) => {
  const response = await fetch(url);
  const html = await response.text();
  const script = /<script[^>]+src="([^"]+)"/.exec(html)?.[1];

  if (!response.ok || !html.includes("<html") || !script) {
    throw new Error("Packaged dashboard HTML was not served.");
  }

  const asset = await fetch(new URL(script, url));
  const reader = asset.body?.getReader();
  const chunk = await reader?.read();
  await reader?.cancel();

  if (!asset.ok || !chunk?.value?.byteLength) {
    throw new Error("Packaged dashboard JavaScript asset was not served.");
  }
};

await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const store = yield* openRunStore(home);
      const service = makeLocalService({ home, store });

      const daemon = yield* localDaemon({
        home,
        cwd,
        store,
        concurrency: 1,
        port: 0,
        version,
        assets: join(installed, "dist/dashboard"),
      });

      const url = yield* daemon.start;
      yield* Effect.promise(() => assertDashboardServed(url));
      // The packed CLI compiles and saves through this daemon, as an installed user would.
      const author = join(cwd, "author");
      yield* Effect.promise(() => packedCli(["save", "entry.ts"], author));
      yield* Effect.promise(() => rm(author, { recursive: true }));

      const { id } = Schema.decodeUnknownSync(
        Schema.fromJsonString(Schema.Struct({ id: Schema.String })),
      )(
        yield* Effect.promise(() =>
          packedCli(["run", "packed", "--value", "21"], join(cwd, "caller")),
        ),
      );

      yield* Effect.forkScoped(daemon.run);
      yield* store.getRun(id).pipe(
        Effect.repeat({
          while: (run) => run?.status === "queued" || run?.status === "running",
          schedule: Schedule.spaced(50),
        }),
        Effect.timeout(30_000),
      );
      const { run } = yield* service.runSnapshot(id);

      if (run.status !== "succeeded" || run.output !== 42) {
        throw new Error(
          `Packed run ${id} ended as ${run.status}. Expected success with output 42.`,
        );
      }
    }),
  ),
);

const stopAutostartedDaemon = async () => {
  const daemon = readDaemonFile(home);

  if (!daemon) {
    return;
  }

  process.kill(daemon.pid, "SIGTERM");
  const stopDeadline = Date.now() + 5_000;

  while (Date.now() < stopDeadline && readDaemonFile(home)) {
    await Bun.sleep(50);
  }

  if (readDaemonFile(home)) {
    process.kill(daemon.pid, "SIGKILL");
    throw new Error("Packaged CLI daemon did not stop cleanly.");
  }
};

try {
  await packedCli(["list"]);

  if (!readDaemonFile(home)) {
    throw new Error("Packaged CLI daemon autostart left no discovery file.");
  }
} finally {
  await stopAutostartedDaemon();
}

console.log(
  "Packed SDK, strict declarations, cross-directory run with source removed, builtin parser, worker, dashboard assets and CLI daemon autostart passed.",
);
