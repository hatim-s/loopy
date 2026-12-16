import { join } from "node:path";
import { removeDaemonFile, writeDaemonFile } from "../../src/local/daemon/file";
import { tryPidLock } from "../../src/os";

// Stands in for a daemon. It holds the home lock and publishes discovery until SIGTERM.
// With "ignore-term" it keeps running, like a daemon stuck in shutdown.
const [home, mode] = process.argv.slice(2);

if (home === undefined) {
  throw new Error("Expected a fixture home.");
}

const lock = tryPidLock(join(home, "daemon.lock"));

if (lock.kind !== "acquired") {
  throw new Error("Fixture did not acquire the daemon lock.");
}

const token = crypto.randomUUID();

const startedAt = new Date().toISOString();

// Install signals only a daemon that answers its own discovery token.
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: (request) =>
    request.headers.get("authorization") === `Bearer ${token}`
      ? Response.json({ pid: process.pid, startedAt, concurrency: 1, running: 0, nextWakeAt: null })
      : new Response(null, { status: 401 }),
});

writeDaemonFile(home, { pid: process.pid, port: server.port ?? 0, token, startedAt });

process.on("SIGTERM", () => {
  if (mode === "ignore-term") {
    return;
  }

  removeDaemonFile(home, token);
  lock.release();
  process.exit(0);
});

setInterval(() => {}, 1000);
