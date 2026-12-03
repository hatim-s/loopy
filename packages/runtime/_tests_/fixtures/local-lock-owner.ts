import { join } from "node:path";
import { acquireCatalogLock } from "../../src/local/catalog-files";
import { acquireFileLock } from "../../src/os/file-lock";
import { tryPidLock } from "../../src/os/pid-lock";

const home = process.argv[2];

if (home === undefined) {
  throw new Error("Expected a fixture home.");
}

const releaseCatalog = acquireCatalogLock(join(home, "loopies", "locked.json"));

const releaseSecrets = acquireFileLock(join(home, ".secrets.lock.sqlite"), "fixture secret update");

const daemon = tryPidLock(join(home, "daemon.lock"));

if (daemon.kind !== "acquired") {
  throw new Error("Fixture did not acquire the daemon lock.");
}

await Bun.write(join(home, "ready"), "ready");

await Bun.stdin.text();

daemon.release();

releaseSecrets();

releaseCatalog();
