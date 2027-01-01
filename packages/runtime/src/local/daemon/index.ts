import { mkdirSync } from "node:fs";
import type { RunRecord } from "@loopy/core";
import type { Cause } from "effect";
import { Clock, Effect } from "effect";
import { LocalExecutor, openWorkerPool, snapshotWorker } from "../../executor";
import { makeDaemon, PreparationError, ScheduleDefinitionError } from "../../host";
import { SecretStore } from "../../os";
import { requireDefinition, requireSecrets } from "../../service";
import { openRunStore, type SqlRunStore } from "../../store";
import { Registry } from "../registry";
import { startServer } from "../server/start-server";
import { makeLocalService } from "../service";
import { claimDaemonHome } from "./claim";
import { LocalDaemonError } from "./error";
import { removeDaemonFile, writeDaemonFile } from "./file";

type DaemonOptions = {
  home: string;
  cwd: string;
  store: SqlRunStore;
  concurrency: number;
  port: number;
  /** The Loopy package version this daemon runs, published in discovery and the daemon view. */
  version: string;
  /** How long stop lets running attempts finish before interrupting them. */
  stopGraceMs?: number;
  assets: string;
  secretStore?: SecretStore;
  onError?: (cause: Cause.Cause<unknown>, run?: RunRecord) => void;
};

const composeDaemon = (
  options: DaemonOptions & { afterActivation?: () => void },
  claimLock?: Effect.Effect<() => void, LocalDaemonError>,
) =>
  Effect.gen(function* () {
    const secretStore = options.secretStore ?? new SecretStore(options.home);

    const registry = yield* Registry.make(options.home, secretStore).pipe(
      Effect.mapError(
        (cause) => new LocalDaemonError({ operation: "start", reason: "failed", cause }),
      ),
    );

    // All workers in this daemon use the same copy across package upgrades.
    const worker = yield* snapshotWorker(options.home).pipe(
      Effect.mapError(
        (cause) => new LocalDaemonError({ operation: "start", reason: "failed", cause }),
      ),
    );

    const daemon = yield* makeDaemon({
      store: options.store,
      concurrency: options.concurrency,
      stopGraceMs: options.stopGraceMs,
      onError: options.onError,
      definitionFor: ({ slug, definitionSource }) =>
        Effect.gen(function* () {
          const rebind =
            "Verify the global definition and save the schedule again from its recorded workspace using loopy schedule.";

          if (definitionSource === undefined) {
            return {
              blocked: `Schedule disabled because its original source was never recorded. ${rebind}`,
            };
          }

          const saved = yield* requireDefinition(registry, slug);

          if (saved.source !== definitionSource) {
            return {
              blocked: `Schedule disabled because the global slug belongs to a different source. ${rebind}`,
            };
          }

          // A secret removed after the schedule was saved fails this slot and retries, so setting
          // the secret again resumes the schedule without saving it again.
          yield* requireSecrets(secretStore, saved);

          return saved;
        }).pipe(Effect.mapError((cause) => new ScheduleDefinitionError({ cause }))),
      prepare: (run) =>
        Effect.gen(function* () {
          const { afterActivation } = options;

          if (afterActivation) {
            yield* Effect.addFinalizer(() => Effect.sync(afterActivation));
          }

          const graph = yield* registry.revisionGraph(run.revision);

          return {
            graph,
            executor: new LocalExecutor({
              home: options.home,
              workspace: run.workspace,
              mode: graph.meta.mode,
              secrets: graph.meta.secrets,
              secretStore,
              worker: yield* openWorkerPool(worker, graph.meta.mode),
              bundlePath: (hash) => registry.bundlePath(hash),
            }),
          };
        }).pipe(Effect.mapError((cause) => new PreparationError({ cause }))),
    });

    const service = makeLocalService({
      home: options.home,
      store: options.store,
      registry,
      secretStore,
    });

    const startedAt = new Date(yield* Clock.currentTimeMillis).toISOString();
    const token = crypto.randomUUID();
    let server: ReturnType<typeof startServer> | undefined;
    let releaseLock: (() => void) | undefined;
    let stopped = false;

    // Uninterruptible, so a claimed lock always reaches the finalizer that releases it.
    const claim =
      claimLock === undefined
        ? Effect.void
        : Effect.uninterruptible(
            Effect.map(claimLock, (release) => {
              releaseLock = release;
            }),
          );

    const start = Effect.suspend(() =>
      server && !stopped ? Effect.succeed(server.url) : Effect.andThen(claim, listen),
    );

    const listen = Effect.suspend(() => {
      let created = false;

      return Effect.try({
        try: () => {
          if (stopped) {
            throw new Error("This daemon has stopped. Create a new daemon scope.");
          }

          // Discovery is published after the listener binds, so it always names a live port.
          server = startServer({
            ...options,
            service,
            token,
            daemon: {
              pid: process.pid,
              version: options.version,
              startedAt,
              concurrency: options.concurrency,
            },
          });
          created = true;
          writeDaemonFile(options.home, {
            pid: process.pid,
            port: server.port,
            token,
            startedAt,
            version: options.version,
          });

          return server.url;
        },
        catch: (cause) => new LocalDaemonError({ operation: "start", reason: "failed", cause }),
      }).pipe(
        Effect.catchTag("LocalDaemonError", (error) => {
          if (!created) {
            return Effect.andThen(Effect.orDie(unlock), Effect.fail(error));
          }

          stopped = true;

          return Effect.fail(error).pipe(
            Effect.ensuring(
              closeListener.pipe(Effect.ensuring(unlock.pipe(Effect.orDie)), Effect.orDie),
            ),
          );
        }),
      );
    });

    const closeListener = Effect.gen(function* () {
      const active = server;

      if (active) {
        yield* Effect.tryPromise({
          try: () => active.stop(),
          catch: (cause) => new LocalDaemonError({ operation: "stop", reason: "failed", cause }),
        }).pipe(
          Effect.interruptible,
          Effect.timeoutOrElse({
            duration: 5000,
            orElse: () =>
              Effect.fail(
                new LocalDaemonError({ operation: "stop", reason: "timeout", cause: undefined }),
              ),
          }),
        );
      }
    });

    const removeDiscovery = Effect.try({
      try: () => removeDaemonFile(options.home, token),
      catch: (cause) => new LocalDaemonError({ operation: "stop", reason: "failed", cause }),
    });

    const unlock = Effect.try({
      try: () => {
        const release = releaseLock;
        releaseLock = undefined;
        release?.();
      },
      catch: (cause) => new LocalDaemonError({ operation: "stop", reason: "failed", cause }),
    });

    const stop = yield* Effect.cached(
      Effect.uninterruptible(
        Effect.gen(function* () {
          stopped = true;
          // Withdraw discovery first so no CLI sends work to a daemon that is going away, then stop
          // accepting requests before the bounded drain and the database release.
          const discovery = yield* Effect.exit(removeDiscovery);
          // No attempt starts while the listener closes, which can take seconds.
          yield* daemon.halt;
          const listener = yield* Effect.exit(closeListener.pipe(Effect.ensuring(daemon.stop)));
          yield* unlock;
          yield* discovery;
          yield* listener;
        }),
      ),
    );

    yield* Effect.addFinalizer(() => stop.pipe(Effect.orDie));

    return {
      startedAt,
      concurrency: options.concurrency,
      start,
      stop,
      wake: daemon.wake,
      run: Effect.andThen(start, daemon.run),
    };
  });

/** Compose a daemon with a caller-owned store. The daemon scope closes before the store scope. */
export const localDaemon = (options: DaemonOptions) =>
  composeDaemon(options, claimDaemonHome(options.home));

/** The foreground owner holds the home lock from before SQLite migration until the store closes. */
export const runLocalDaemon = (
  options: Omit<DaemonOptions, "store"> & { leaseMs?: number },
  onStarted: (url: string) => void,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* Effect.acquireRelease(
        Effect.try({
          try: () => mkdirSync(options.home, { recursive: true, mode: 0o700 }),
          catch: (cause) => new LocalDaemonError({ operation: "start", reason: "failed", cause }),
        }).pipe(Effect.andThen(claimDaemonHome(options.home))),
        (release) => Effect.sync(release),
      );
      const store = yield* openRunStore(options.home, { leaseMs: options.leaseMs });
      // Closed IPC channels can hold native buffers long after the JS heap goes quiet.
      // Collect between batches in the dedicated daemon only, never in an embedding app.
      let completed = 0;

      const daemon = yield* composeDaemon({
        ...options,
        store,
        afterActivation: () => {
          completed++;

          if (completed === 16) {
            completed = 0;
            Bun.gc(true);
          }
        },
      });

      onStarted(yield* daemon.start);
      yield* daemon.run;
    }),
  );
