import { join } from "node:path";
import { removeDaemonFile, writeDaemonFile } from "../../src/local/daemon/file";
import { tryPidLock } from "../../src/os";

// Stands in for a daemon. It holds the home lock and publishes discovery until SIGTERM.
// With "ignore-term" it keeps running, like a daemon stuck in shutdown. With "drain" it withdraws
// discovery at once and holds the lock a while longer, like a daemon draining its attempts. With
// "late" it holds the lock for a while before it publishes, like a daemon still starting. With
// "deaf" it stops answering a while before it withdraws discovery.
// Its daemon view has no version, like a daemon from before the version handshake.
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

if (mode === "late") {
  await Bun.sleep(500);
}

process.on("SIGTERM", async () => {
  if (mode === "ignore-term") {
    return;
  }

  if (mode === "deaf") {
    await server.stop(true);
    await Bun.sleep(1_000);
  }

  removeDaemonFile(home, token);

  setTimeout(
    () => {
      lock.release();
      process.exit(0);
    },
    mode === "drain" ? 500 : 0,
  );
});

// Published last, as in the real daemon, so a signal sent on sight of it always finds the handler.
writeDaemonFile(home, { pid: process.pid, port: server.port ?? 0, token, startedAt });

setInterval(() => {}, 1000);
