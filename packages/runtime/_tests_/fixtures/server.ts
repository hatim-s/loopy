import { join } from "node:path";
import { loopy } from "@loopy/sdk";
import { Effect, type Scope } from "effect";
import { localDaemon, makeLocalService } from "../../src/local";
import type { SecretStore } from "../../src/os";
import { openRunStore, type SqlRunStore } from "../../src/store";
import { fixture, save } from "./project";
import { fixtureStore } from "./service-runtime";
import { fixtureScope, runScoped } from "./test-scope";
import { TEST_VERSION } from "./version";

type TestDaemonOptions = {
  home: string;
  cwd: string;
  store?: SqlRunStore;
  port?: number;
  concurrency?: number;
  assets?: string;
  scope?: Scope.Scope;
  secretStore?: SecretStore;
  stopGraceMs?: number;
};

/** Opens a store if needed and composes a local daemon inside the ambient Effect scope. */
export function openTestDaemon(options: Omit<TestDaemonOptions, "scope">) {
  return Effect.gen(function* () {
    const store = options.store ?? (yield* openRunStore(options.home));

    const daemon = yield* localDaemon({
      home: options.home,
      cwd: options.cwd,
      store,
      port: options.port ?? 0,
      concurrency: options.concurrency ?? 4,
      version: TEST_VERSION,
      stopGraceMs: options.stopGraceMs,
      assets: options.assets ?? join(options.cwd, "assets"),
      secretStore: options.secretStore,
    });

    return { store, daemon };
  });
}

/** Opens a local daemon on port 0, starts its HTTP server, and binds cleanup to the test scope. */
export async function startTestDaemon(options: TestDaemonOptions) {
  const scope = options.scope ?? fixtureScope();

  return runScoped(
    Effect.gen(function* () {
      const { store, daemon } = yield* openTestDaemon(options);
      const url = new URL(yield* daemon.start);
      const token = daemonToken(url);

      if (token === null) {
        throw new Error("Expected daemon URL to carry a bearer token.");
      }

      return { store, daemon, url, token };
    }),
    scope,
  );
}

/** A saved one-node loopy with its store and a local service over them. */
export async function serviceFixture(name: string) {
  const f = fixture(loopy(name, { input: {}, run: () => 1 }));
  await save(f);
  const store = await fixtureStore(f.home);

  const service = makeLocalService({
    store,
    home: f.home,
  });

  return { f, store, service };
}

/** The daemon's start URL carries its bearer token in the fragment, where the dashboard reads it. */
export function daemonToken(url: URL) {
  return new URLSearchParams(url.hash.slice(1)).get("token");
}
