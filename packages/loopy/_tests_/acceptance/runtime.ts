import { open } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  decodeRouteResponse,
  type RunSnapshotView,
  type RunView,
  routes,
  routeUrl,
} from "@loopy/contract";
import { readDaemonFile } from "@loopy/runtime/local";
import { Data, Effect, Schedule } from "effect";

const cliPath = resolve(import.meta.dir, "../../../cli/src/index.ts");

export class AcceptanceError extends Data.TaggedError("AcceptanceError")<{
  operation: string;
  cause: unknown;
}> {}

export const io = <A>(operation: string, body: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({ try: body, catch: (cause) => new AcceptanceError({ operation, cause }) });

export const verify = <A>(body: () => A) =>
  Effect.try({ try: body, catch: (cause) => new AcceptanceError({ operation: "verify", cause }) });

type RunRead = typeof routes.run | typeof routes.runGraph | typeof routes.runSummary;

export class Runtime {
  private child?: ReturnType<typeof Bun.spawn>;
  private log?: Awaited<ReturnType<typeof open>>;
  private ordinal = 0;
  readonly starts: number[] = [];
  readonly home: string;
  readonly env;

  constructor(
    readonly root: string,
    readonly workspace: string,
  ) {
    this.home = join(root, "home");
    this.env = {
      HOME: root,
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      LOOPY_HOME: this.home,
      XDG_CONFIG_HOME: join(root, "config"),
      XDG_CACHE_HOME: join(root, "cache"),
    };
  }

  private command(...args: string[]) {
    return [
      process.execPath,
      "--no-env-file",
      cliPath,
      "--home",
      this.home,
      "--cwd",
      this.workspace,
      ...args,
    ];
  }

  cli(...args: string[]) {
    return Effect.acquireUseRelease(
      Effect.try({
        try: () =>
          Bun.spawn(this.command(...args), {
            cwd: this.workspace,
            env: this.env,
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
          }),
        catch: (cause) => new AcceptanceError({ operation: "spawn CLI", cause }),
      }),
      (child) =>
        io(`CLI ${args[0]}`, async (signal) => {
          const abort = () => child.kill("SIGKILL");
          signal.addEventListener("abort", abort, { once: true });
          const timer = setTimeout(abort, 20_000);

          try {
            const [stdout, stderr, exitCode] = await Promise.all([
              new Response(child.stdout).text(),
              new Response(child.stderr).text(),
              child.exited,
            ]);

            await Bun.write(
              join(this.root, `cli-${++this.ordinal}.json`),
              JSON.stringify({ args, stdout, stderr, exitCode }, null, 2),
            );

            if (exitCode !== 0) {
              throw new Error(`CLI ${args[0]} exited ${exitCode}: ${stderr}`);
            }

            return stdout;
          } finally {
            clearTimeout(timer);
            signal.removeEventListener("abort", abort);
          }
        }),
      (child) =>
        io("release CLI", async () => {
          if (child.exitCode === null) {
            child.kill("SIGKILL");
          }

          await child.exited;
        }),
    );
  }

  start() {
    return Effect.gen({ self: this }, function* () {
      yield* Effect.uninterruptible(
        io("start daemon", async () => {
          if (this.child || readDaemonFile(this.home)) {
            throw new Error("Refusing to adopt an existing daemon.");
          }

          this.log = await open(join(this.root, "daemon.log"), "a", 0o600);
          this.child = Bun.spawn(
            this.command(
              "--lease-ms",
              "2000",
              "daemon",
              "run",
              "--port",
              "0",
              "--concurrency",
              "4",
            ),
            {
              cwd: this.workspace,
              env: this.env,
              stdin: "ignore",
              stdout: this.log.fd,
              stderr: this.log.fd,
            },
          );
          this.starts.push(this.child.pid);
        }),
      );
      yield* this.until(
        Effect.sync(() => {
          if (this.child?.exitCode !== null) {
            throw new Error("Daemon exited before readiness. Inspect daemon.log.");
          }

          return readDaemonFile(this.home)?.pid === this.child.pid;
        }),
      );
    });
  }

  read<R extends RunRead>(route: R, id: string) {
    const path = routeUrl<RunRead>(route, { params: { id } });

    return io(`GET ${path}`, async (signal) => {
      const record = readDaemonFile(this.home);

      if (!record || record.pid !== this.child?.pid) {
        throw new Error("Daemon ownership mismatch.");
      }

      const response = await fetch(`http://127.0.0.1:${record.port}${path}`, {
        headers: { Authorization: `Bearer ${record.token}` },
        signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      });

      const result = decodeRouteResponse(route, response.status, await response.text());

      if (result.kind !== "ok") {
        throw new Error(`GET ${path} returned HTTP ${response.status}: ${result.kind}`);
      }

      return result.value;
    });
  }

  summary(id: string, until?: (run: RunView) => boolean) {
    const read = this.read(routes.runSummary, id);

    // Paused, suspended and terminal states can be polled less often than a transient retry.
    return until ? this.until(read, ({ run }) => until(run), 250) : read;
  }

  snapshot(id: string, until?: (run: RunView) => boolean) {
    const read = this.read(routes.run, id);

    return until ? this.summary(id, until).pipe(Effect.andThen(read)) : read;
  }

  writeSnapshot(name: string, snapshot: RunSnapshotView) {
    return io(`write ${name}`, () =>
      Bun.write(join(this.root, `${name}.json`), JSON.stringify(snapshot, null, 2)),
    );
  }

  until<A, E>(read: Effect.Effect<A, E>, until: (value: A) => boolean = Boolean, interval = 100) {
    return read.pipe(
      Effect.repeat({ until, schedule: Schedule.spaced(interval) }),
      Effect.timeoutOrElse({
        duration: 30_000,
        orElse: () =>
          Effect.fail(new AcceptanceError({ operation: "deadline", cause: "30s exceeded" })),
      }),
    );
  }

  stop(signal: "SIGTERM" | "SIGKILL" = "SIGTERM") {
    return Effect.uninterruptible(
      io("stop daemon", async () => {
        const child = this.child;

        if (!child) {
          await this.log?.close();
          this.log = undefined;

          return;
        }

        child.kill(signal);
        const timer = setTimeout(() => child.kill("SIGKILL"), 5000);

        try {
          await child.exited;
        } finally {
          clearTimeout(timer);
          this.child = undefined;
          await this.log?.close();
          this.log = undefined;
        }
      }),
    );
  }
}
