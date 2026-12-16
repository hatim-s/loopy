import { join } from "node:path";
import { Effect } from "effect";
import { privateDirectoryExists } from "../os";
import { BunSqlDriver } from "./bun-driver";
import { localOwnerPolicy } from "./local-owner";
import { storageOperation } from "./operation";
import { SqlRunStore } from "./run-store";
import { upgradeLegacyHome } from "./schema/legacy";

type LocalOptions = { leaseMs?: number };

// Subscribers see only commits made through this connection. SQLite has no cross-connection
// change signal, so a second writer's commits reach them only through a later re-read.
export const makeSqliteRunStore = (file: string, options: LocalOptions = {}) =>
  Effect.acquireRelease(
    storageOperation("open", () => {
      const driver = new BunSqlDriver(file);

      try {
        driver.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000");
        upgradeLegacyHome(driver);

        return new SqlRunStore(driver, { ...options, owner: localOwnerPolicy() });
      } catch (error) {
        driver.close();
        throw error;
      }
    }),
    (store) => store.close().pipe(Effect.orDie),
  );

export function openRunStore(home: string, options: LocalOptions = {}) {
  return Effect.gen(function* () {
    // Run inputs, outputs and logs live here, so other local users must not read the home.
    yield* storageOperation("prepareHome", () =>
      privateDirectoryExists(home, { create: true, repair: true, label: "The Loopy home" }),
    );

    return yield* makeSqliteRunStore(join(home, "runs.sqlite"), options);
  });
}
