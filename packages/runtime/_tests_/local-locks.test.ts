import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loopy } from "@loopy/sdk";
import { Effect } from "effect";
import { Registry } from "../src/local";
import { tryPidLock } from "../src/os/pid-lock";
import { builtBody } from "./fixtures/compiled";
import { qualityTestRoot } from "./fixtures/quality-test-root";
import { fixtureSecretStore } from "./fixtures/secret-store";
import { onCleanup } from "./fixtures/test-scope";
import { waitForFile } from "./fixtures/wait";

test("catalog, secrets and daemon locks exclude a live process and recover after SIGKILL", async () => {
  const root = qualityTestRoot("local-locks");
  const home = join(root, "home");
  const secrets = fixtureSecretStore(home);
  const registry = await Effect.runPromise(Registry.make(home, secrets));

  const body = await builtBody(
    loopy("locked", { input: {}, run: () => null }),
    { path: join(root, "locked.ts"), workspace: root },
    "// saved source",
  );

  await Effect.runPromise(secrets.set("existing", "value"));
  const daemonLock = join(home, "daemon.lock");
  const sourcePin = join(home, "sources", "locked", `${body.revision}.json`);
  mkdirSync(`${sourcePin}.lock`, { recursive: true });
  writeFileSync(`${daemonLock}.guard`, "1");

  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      join(import.meta.dir, "fixtures", "local-lock-owner.ts"),
      home,
    ],
    {
      cwd: root,
      env: { HOME: home, LOOPY_HOME: home },
      stdin: "pipe",
      stdout: "ignore",
      stderr: "inherit",
    },
  );

  onCleanup(async () => {
    child.kill("SIGKILL");
    await child.exited;
  });

  await waitForFile(join(home, "ready"), { timeoutMs: 4000 });
  await expect(Effect.runPromise(registry.save(body))).rejects.toThrow(
    "Another catalog write holds",
  );
  expect((await Effect.runPromise(Effect.flip(secrets.set("added", "value")))).cause).toEqual(
    expect.objectContaining({ message: expect.stringContaining("Another secret update holds") }),
  );
  expect(tryPidLock(daemonLock)).toEqual({ kind: "held", pid: child.pid });

  child.kill("SIGKILL");
  await child.exited;
  expect(child.signalCode).toBe("SIGKILL");
  await Effect.runPromise(registry.save(body));
  expect(await Effect.runPromise(registry.get("locked"))).toMatchObject({
    revision: body.revision,
  });
  expect(JSON.parse(readFileSync(sourcePin, "utf8"))).toMatchObject({
    status: "available",
    files: [{ content: "// saved source" }],
  });
  await Effect.runPromise(secrets.set("added", "value"));
  expect(await Effect.runPromise(secrets.list())).toEqual(["added", "existing"]);

  // A recycled PID in a marker written by this version cannot claim the OS lock.
  const marker = readFileSync(daemonLock, "utf8");
  writeFileSync(daemonLock, marker.replace(String(child.pid), String(process.pid)));
  const daemon = tryPidLock(daemonLock);

  if (daemon.kind !== "acquired") {
    throw new Error("The killed daemon still holds the lock.");
  }

  onCleanup(daemon.release);
  expect(tryPidLock(daemonLock)).toEqual({ kind: "held", pid: process.pid });
});

test("daemon startup honors a live legacy PID file", () => {
  const file = join(qualityTestRoot("legacy-pid-lock"), "daemon.lock");
  const marker = `${process.pid} legacy-nonce`;
  writeFileSync(file, marker);
  expect(tryPidLock(file)).toEqual({ kind: "held", pid: process.pid });
  expect(readFileSync(file, "utf8")).toBe(marker);
});
