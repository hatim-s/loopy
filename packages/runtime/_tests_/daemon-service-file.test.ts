import { expect, test } from "bun:test";
import { Effect } from "effect";
import type { DaemonOperations } from "../src/local/daemon/install-files";
import { launchdManager, systemdManager } from "../src/local/daemon/managers";
import { daemonServiceFile } from "../src/local/daemon-service-file";

const userHome = "/users/test";

function recordingOperations(files: string[]): DaemonOperations {
  return {
    writeFile: (path) =>
      Effect.sync(() => {
        files.push(path);
      }),
    removeFile: () => Effect.void,
    readFile: () => Effect.succeed(null),
    exec: () => Effect.succeed({ code: 0, stdout: "", stderr: "" }),
  };
}

const spec = {
  home: "/data/loopy",
  command: ["/opt/bun", "daemon", "run"] as const,
  path: "/usr/bin",
};

test("the service file path matches the file each service manager installs", async () => {
  const launchd: string[] = [];
  const systemd: string[] = [];

  await Effect.runPromise(
    launchdManager({ userHome, uid: 501, operations: recordingOperations(launchd) }).install(spec),
  );
  await Effect.runPromise(
    systemdManager({ userHome, operations: recordingOperations(systemd) }).install(spec),
  );

  expect([daemonServiceFile(userHome, "darwin")]).toEqual(launchd);
  expect([daemonServiceFile(userHome, "linux")]).toEqual(systemd);
  expect(daemonServiceFile(userHome, "win32")).toBeNull();
});
