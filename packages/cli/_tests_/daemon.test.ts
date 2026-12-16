import { expect, test } from "bun:test";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { daemonUrl, readDaemonFile, writeDaemonFile } from "@loopy/runtime/local";
import { Effect, Exit, Scope } from "effect";
import { qualityTestRoot } from "../../runtime/_tests_/fixtures/quality-test-root";
import { daemonToken, startTestDaemon } from "../../runtime/_tests_/fixtures/server";
import { onCleanup } from "../../runtime/_tests_/fixtures/test-scope";
import { until, waitForExit } from "../../runtime/_tests_/fixtures/wait";
import { cli, spawnCli } from "./fixtures/cli";

function place() {
  return { home: qualityTestRoot("daemon-home"), cwd: qualityTestRoot("daemon-cwd") };
}

async function startInProcess(at: ReturnType<typeof place>, scope?: Scope.Scope) {
  return (await startTestDaemon({ ...at, concurrency: 2, scope })).url;
}

/** Spawns a foreground daemon that the test's scope stops if the test does not. */
function foreground(at: ReturnType<typeof place>, args: string[]) {
  const child = spawnCli(at, args, "ignore");

  onCleanup(async () => {
    child.kill();
    await child.exited;
  });

  return child;
}

test("autostart replaces discovery left on a reused PID, detaches and logs to the home", async () => {
  const at = place();
  // A crashed daemon's record whose PID now belongs to a live process that holds no home lock.
  writeDaemonFile(at.home, {
    pid: process.pid,
    port: 1,
    token: "stale",
    startedAt: new Date().toISOString(),
  });
  const listed = await cli(at, "list");
  const record = readDaemonFile(at.home);

  if (record === undefined) {
    throw new Error(`Autostart published no daemon. ${listed.stderr}`);
  }

  onCleanup(async () => {
    process.kill(record.pid, "SIGTERM");
    await waitForExit(record.pid);
  });
  expect(listed).toMatchObject({ code: 0, stderr: "" });
  expect(record.pid).not.toBe(process.pid);
  // Its own process group, so Ctrl-C in the starting terminal never reaches it.
  const group = Bun.spawnSync(["ps", "-o", "pgid=", "-p", String(record.pid)]);
  expect(Number(group.stdout.toString().trim())).toBe(record.pid);
  const log = join(at.home, "logs", "daemon.log");
  expect(statSync(join(at.home, "logs")).mode & 0o777).toBe(0o700);
  expect(statSync(log).mode & 0o777).toBe(0o600);
  expect(readFileSync(log, "utf8")).toContain("Run loopy ui to open the dashboard.");
});

test("a caller that requires an independent daemon cannot start one during discovery", async () => {
  const at = place();
  const missing = await cli(at, "--require-daemon", "list");
  expect(missing.code).toBe(1);
  expect(missing.stderr).toContain("No running daemon");
  expect(existsSync(join(at.home, "runs.sqlite"))).toBe(false);

  await startInProcess(at);
  const response = await cli(at, "--require-daemon", "list");
  expect(response.code).toBe(0);
  expect(JSON.parse(response.stdout)).toEqual([]);
  expect(readDaemonFile(at.home)?.pid).toBe(process.pid);
});

test("ui and daemon status read the private discovery file, which clean shutdown removes", async () => {
  const at = place();
  const scope = Scope.makeUnsafe();
  onCleanup(() => Effect.runPromise(Scope.close(scope, Exit.void)));
  const url = await startInProcess(at, scope);
  expect(statSync(join(at.home, "daemon.json")).mode & 0o777).toBe(0o600);
  const record = readDaemonFile(at.home);
  expect(record).toMatchObject({
    pid: process.pid,
    port: Number(url.port),
    token: daemonToken(url),
    startedAt: expect.any(String),
  });

  const ui = await cli(at, "ui");
  expect(ui.stdout.trim()).toBe(url.toString());
  expect(ui.code).toBe(0);

  const status = await cli(at, "daemon", "status");
  expect(JSON.parse(status.stdout)).toEqual(record);
  expect(status.code).toBe(0);
  await Effect.runPromise(Scope.close(scope, Exit.void));
  expect(existsSync(join(at.home, "daemon.json"))).toBe(false);
});

test("ui starts the foreground daemon when discovery is absent and removes it on SIGTERM", async () => {
  const at = place();
  const child = foreground(at, ["ui", "--port", "0"]);
  const record = await until("daemon discovery", () => readDaemonFile(at.home));
  expect(record.pid).toBe(child.pid);
  const reader = child.stdout.getReader();
  const chunk = await reader.read();
  expect(new TextDecoder().decode(chunk.value).trim()).toBe(daemonUrl(record));
  reader.releaseLock();
  child.kill("SIGTERM");
  expect(await child.exited).toBe(0);
  expect(existsSync(join(at.home, "daemon.json"))).toBe(false);
});

test("second foreground daemon reports an actionable error", async () => {
  const at = place();
  await startInProcess(at);
  const second = await cli(at, "daemon", "run", "--port", "0");
  expect(second.code).toBe(1);
  expect(second.stderr).toContain("A daemon is already running for this home");
  expect(readDaemonFile(at.home)?.pid).toBe(process.pid);
});

test("a live legacy daemon prevents the next version from opening the database", async () => {
  const at = place();
  writeFileSync(join(at.home, "daemon.lock"), `${process.pid} existing-owner`);
  const second = await cli(at, "daemon", "run", "--port", "0");
  expect(second.code).toBe(1);
  expect(second.stderr).toContain("A daemon is already running for this home");
  expect(existsSync(join(at.home, "runs.sqlite"))).toBe(false);
});

test("ui refuses an explicit port that differs from the running daemon", async () => {
  const at = place();
  const port = Number((await startInProcess(at)).port);
  const ui = await cli(at, "ui", "--port", String(port + 1));
  expect(ui.stderr).toContain(`A daemon is already running on port ${port}.`);
  expect(ui.code).toBe(1);
});

test("daemon run stdout never contains its bearer token", async () => {
  const at = place();
  const child = foreground(at, ["daemon", "run", "--port", "0"]);
  const record = await until("daemon discovery", () => readDaemonFile(at.home));
  child.kill("SIGTERM");
  expect(await child.exited).toBe(0);
  const output = await new Response(child.stdout).text();
  expect(output).toContain(`http://127.0.0.1:${record.port}`);
  expect(output).toContain("loopy ui");
  expect(output).not.toContain(record.token);
});
