import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { readDaemonFile } from "../src/local";
import { writeDaemonFile } from "../src/local/daemon/file";
import { awaitDiscoveredDaemon, stopDiscoveredDaemon } from "../src/local/daemon/handover";
import { stopDaemon } from "../src/local/daemon/install";
import { probePidLock, writeFileAtomically } from "../src/os";
import { tryFileLock } from "../src/os/file-lock";
import { qualityTestRoot } from "./fixtures/quality-test-root";
import { onCleanup } from "./fixtures/test-scope";
import { until } from "./fixtures/wait";

const OWNER = join(import.meta.dir, "fixtures/discovery-owner.ts");

function spawnOwner(home: string, mode: string) {
  const child = Bun.spawn([process.execPath, "--no-env-file", OWNER, home, mode], {
    stdout: "ignore",
    stderr: "inherit",
  });

  onCleanup(async () => {
    child.kill("SIGKILL");
    await child.exited;
  });

  return child;
}

async function publishedOwner(home: string, mode = "graceful") {
  const child = spawnOwner(home, mode);

  return { child, record: await until("fixture discovery", () => readDaemonFile(home)) };
}

const retry = "loopy daemon restart";

test("stop signals a daemon from an older version and waits until it releases the home lock", async () => {
  const home = qualityTestRoot("handover-stop");
  const { child, record } = await publishedOwner(home, "drain");
  expect(record.pid).toBe(child.pid);
  expect(await Effect.runPromise(stopDiscoveredDaemon(home, { retry }))).toBe(child.pid);
  // Discovery goes first, so returning proves the wait followed the lock.
  expect(probePidLock(join(home, "daemon.lock")).kind).toBe("free");
  expect(await child.exited).toBe(0);
  // With nothing running, stopping is a no-op.
  expect(await Effect.runPromise(stopDiscoveredDaemon(home, { retry }))).toBeUndefined();
});

test("stop waits for a daemon that holds the lock before it publishes, then stops it", async () => {
  const home = qualityTestRoot("handover-starting");
  const child = spawnOwner(home, "late");
  // Probing would take the OS lock for a moment and could refuse the starting daemon. The marker
  // appears only once the daemon holds that lock.
  await until("the starting daemon's lock marker", () => existsSync(join(home, "daemon.lock")));
  expect(readDaemonFile(home)).toBeUndefined();

  expect(await Effect.runPromise(stopDaemon(home, retry))).toEqual({
    pid: child.pid,
    service: false,
  });
  expect(await child.exited).toBe(0);
  expect(probePidLock(join(home, "daemon.lock")).kind).toBe("free");
});

test("stop waits out a daemon that stopped answering before it withdrew discovery", async () => {
  const home = qualityTestRoot("handover-deaf");
  const { child, record } = await publishedOwner(home, "deaf");
  // A service manager signals the daemon and returns before it has shut down.
  child.kill("SIGTERM");
  await until("the closed listener", () =>
    fetch(`http://127.0.0.1:${record.port}`).then(
      () => undefined,
      () => true,
    ),
  );
  expect(readDaemonFile(home)?.pid).toBe(child.pid);

  expect(await Effect.runPromise(stopDaemon(home, retry))).toEqual({
    pid: child.pid,
    service: false,
  });
  expect(await child.exited).toBe(0);
  expect(probePidLock(join(home, "daemon.lock")).kind).toBe("free");
});

test("stop refuses to continue when the running daemon outlives the bounded wait", async () => {
  const home = qualityTestRoot("handover-stuck");
  const { record } = await publishedOwner(home, "ignore-term");

  const error = await Effect.runPromise(
    Effect.flip(stopDiscoveredDaemon(home, { retry, waitMs: 300 })),
  );

  expect(error.message).toBe(
    `The daemon (PID ${record.pid}) is still stopping after 300 ms. An older Loopy version waits for every running step. Wait for it, or kill PID ${record.pid} and accept that its running steps will be marked uncertain, then rerun loopy daemon restart.`,
  );
  expect(readDaemonFile(home)?.pid).toBe(record.pid);
});

test("stop will not signal a reused PID that a crashed daemon's records still name", async () => {
  const home = qualityTestRoot("handover-reused-pid");
  const bystander = Bun.spawn(["/bin/sleep", "30"], { stdout: "ignore", stderr: "ignore" });

  onCleanup(async () => {
    bystander.kill("SIGKILL");
    await bystander.exited;
  });

  // A replacement daemon holds the lock but has not replaced the crashed daemon's marker yet.
  const release = tryFileLock(join(home, "daemon.lock.sqlite"));
  onCleanup(() => release?.());
  writeFileAtomically(join(home, "daemon.lock"), `${bystander.pid} crashed os-lock`, 0o600);

  writeDaemonFile(home, {
    pid: bystander.pid,
    port: 1,
    token: "crashed",
    startedAt: new Date().toISOString(),
  });

  expect(readDaemonFile(home)?.pid).toBe(bystander.pid);

  const error = await Effect.runPromise(
    Effect.flip(stopDiscoveredDaemon(home, { retry, waitMs: 300 })),
  );

  expect(error.message).toStartWith(`Discovery names PID ${bystander.pid}, but no daemon answered`);
  expect(bystander.exitCode).toBeNull();
});

test("install reports the service's daemon once it publishes and names the log otherwise", async () => {
  const home = qualityTestRoot("handover-start");

  const missing = await Effect.runPromise(
    Effect.flip(awaitDiscoveredDaemon(home, { startMs: 200 })),
  );

  expect(missing.message).toBe(
    `The service started, but no daemon published discovery within 200 ms. Check ${join(home, "logs", "daemon.log")} and the service manager, then retry.`,
  );
  const { record } = await publishedOwner(home);
  expect(await Effect.runPromise(awaitDiscoveredDaemon(home, { startMs: 200 }))).toEqual(record);
});
