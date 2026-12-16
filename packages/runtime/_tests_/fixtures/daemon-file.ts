import { join } from "node:path";
import { writeDaemonFile } from "../../src/local/daemon/file";
import { tryPidLock } from "../../src/os";
import { onCleanup } from "./test-scope";
import { TEST_VERSION } from "./version";

/**
 * Publishes discovery for a daemon served by this test process. Discovery counts only while
 * its PID holds the home lock, so the fixture holds it until the test ends.
 */
export function publishDaemonFile(
  home: string,
  record: { port: number; token: string; startedAt?: string; version?: string },
) {
  const lock = tryPidLock(join(home, "daemon.lock"));

  if (lock.kind !== "acquired") {
    throw new Error(`Fixture home '${home}' already has a daemon lock holder.`);
  }

  onCleanup(lock.release);
  writeDaemonFile(home, {
    pid: process.pid,
    startedAt: new Date().toISOString(),
    version: TEST_VERSION,
    ...record,
  });
}
