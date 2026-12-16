import { expect, test } from "bun:test";
import { join } from "node:path";
import { Effect } from "effect";
import { readDaemonFile } from "../src/local";
import { writeDaemonFile } from "../src/local/daemon/file";
import { awaitDiscoveredDaemon, stopDiscoveredDaemon } from "../src/local/daemon/handover";
import { writeFileAtomically } from "../src/os";
import { tryFileLock } from "../src/os/file-lock";
import { qualityTestRoot } from "./fixtures/quality-test-root";
import { onCleanup } from "./fixtures/test-scope";
import { until } from "./fixtures/wait";

const OWNER = join(import.meta.dir, "fixtures/discovery-owner.ts");

async function publishedOwner(home: string, mode = "graceful") {
  const child = Bun.spawn([process.execPath, "--no-env-file", OWNER, home, mode], {
    stdout: "ignore",
    stderr: "inherit",
  });

  onCleanup(async () => {
    child.kill("SIGKILL");
    await child.exited;
  });

  return { child, record: await until("fixture discovery", () => readDaemonFile(home)) };
}

test("install stops a running daemon and waits until its discovery clears", async () => {
  const home = qualityTestRoot("handover-stop");
  const { child, record } = await publishedOwner(home);
  expect(record.pid).toBe(child.pid);
  await Effect.runPromise(stopDiscoveredDaemon(home));
  expect(readDaemonFile(home)).toBeUndefined();
  expect(await child.exited).toBe(0);
  // With nothing running, stopping is a no-op.
  await Effect.runPromise(stopDiscoveredDaemon(home));
});

test("install refuses to continue when the running daemon outlives the bounded stop", async () => {
  const home = qualityTestRoot("handover-stuck");
  const { record } = await publishedOwner(home, "ignore-term");
  const error = await Effect.runPromise(Effect.flip(stopDiscoveredDaemon(home, { stopMs: 300 })));
  expect(error.message).toBe(
    `The running daemon (PID ${record.pid}) did not stop within 300 ms. Stop it, then rerun loopy daemon install.`,
  );
  expect(readDaemonFile(home)?.pid).toBe(record.pid);
});

test("install will not signal a reused PID that a crashed daemon's records still name", async () => {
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
  const error = await Effect.runPromise(Effect.flip(stopDiscoveredDaemon(home)));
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
