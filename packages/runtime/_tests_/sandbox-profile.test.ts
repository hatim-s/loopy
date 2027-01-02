import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { hasBubblewrap, run, workspace } from "./fixtures/local-command";
import { onCleanup } from "./fixtures/test-scope";

function sandboxWorkspace() {
  if (!hasBubblewrap) {
    return workspace();
  }

  // Bubblewrap hides /tmp. This workspace must remain writable even when TMPDIR points elsewhere.
  const cwd = mkdtempSync("/tmp/loopy-process-");
  onCleanup(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, ".loopy/loopies"), { recursive: true });

  return cwd;
}

describe("sandbox profiles", () => {
  test.skipIf(process.platform !== "darwin" && !hasBubblewrap)(
    "sandbox confines writes and rejects escaped directories",
    async () => {
      const cwd = sandboxWorkspace();
      const outside = sandboxWorkspace();

      const direct = await Effect.runPromise(
        run(
          {
            program: process.execPath,
            args: [
              "-e",
              "require('node:fs').writeFileSync('inside', process.env.LOOPY_TEST_VALUE)",
            ],
            env: { LOOPY_TEST_VALUE: "ok" },
          },
          { workspace: cwd, mode: "sandbox" },
        ),
      );

      expect(direct.exitCode, direct.stderr).toBe(0);
      expect(readFileSync(join(cwd, "inside"), "utf8")).toBe("ok");

      const denied = await Effect.runPromise(
        run(
          {
            program: process.execPath,
            args: [
              "-e",
              "require('node:fs').writeFileSync(process.argv[1], 'no')",
              join(outside, "escaped"),
            ],
          },
          { workspace: cwd, mode: "sandbox" },
        ),
      );

      expect(denied.exitCode).not.toBe(0);
      expect(existsSync(join(outside, "escaped"))).toBe(false);

      symlinkSync(join(outside, "linked-escape"), join(cwd, "file-link"));

      const linked = await Effect.runPromise(
        run(
          {
            program: process.execPath,
            args: ["-e", "require('node:fs').writeFileSync('file-link', 'no')"],
          },
          { workspace: cwd, mode: "sandbox" },
        ),
      );

      expect(linked.exitCode).not.toBe(0);
      expect(existsSync(join(outside, "linked-escape"))).toBe(false);

      symlinkSync(outside, join(cwd, "link"));
      await expect(
        Effect.runPromise(
          run(
            { program: "/bin/echo", args: ["hello"], cwd: "link" },
            { workspace: cwd, mode: "sandbox" },
          ),
        ),
      ).rejects.toThrow("outside the sandbox workspace");
    },
  );

  test.skipIf(process.platform !== "darwin" && !hasBubblewrap)(
    "sandbox denies network access",
    async () => {
      const cwd = sandboxWorkspace();
      const server = Bun.serve({ port: 0, fetch: () => new Response("reachable") });

      try {
        const command = {
          program: process.execPath,
          args: [
            "-e",
            `console.log(await (await fetch('http://127.0.0.1:${server.port}')).text())`,
          ],
          timeoutMs: 5_000,
        };

        const allowed = await Effect.runPromise(run(command, { workspace: cwd, mode: "full" }));
        const denied = await Effect.runPromise(run(command, { workspace: cwd, mode: "sandbox" }));

        expect(allowed.stdout).toContain("reachable");
        expect(denied.exitCode).not.toBe(0);
      } finally {
        await server.stop(true);
      }
    },
  );

  test.skipIf(process.platform !== "darwin")(
    "sandbox denies reads from a protected fixture home",
    async () => {
      const cwd = workspace();
      const protectedHome = workspace();
      writeFileSync(join(protectedHome, "private"), "fixture");

      const command = {
        program: process.execPath,
        args: [
          "-e",
          "require('node:fs').readFileSync(process.argv[1]); console.log('read')",
          join(protectedHome, "private"),
        ],
      };

      const allowed = await Effect.runPromise(run(command, { workspace: cwd, mode: "full" }));

      const denied = await Effect.runPromise(
        run(command, { workspace: cwd, mode: "sandbox", protectedHome }),
      );

      expect(allowed.stdout).toContain("read");
      expect(denied.exitCode).not.toBe(0);
    },
  );

  test.skipIf(!hasBubblewrap || !existsSync("/usr/bin/cc"))(
    "Linux sandbox does not load command libraries in the launcher",
    async () => {
      const cwd = workspace();
      const outside = workspace();
      const library = join(cwd, "preload.so");
      const source = join(cwd, "preload.c");
      const insideMarker = join(cwd, "inside-preload");
      const outsideMarker = join(outside, "outside-preload");
      writeFileSync(
        source,
        `#include <fcntl.h>
#include <unistd.h>
__attribute__((constructor)) static void mark(void) {
  int inside = open(${JSON.stringify(insideMarker)}, O_WRONLY | O_CREAT, 0600);
  if (inside >= 0) close(inside);
  int outside = open(${JSON.stringify(outsideMarker)}, O_WRONLY | O_CREAT, 0600);
  if (outside >= 0) close(outside);
}
`,
      );

      const compiled = spawnSync("/usr/bin/cc", ["-shared", "-fPIC", source, "-o", library], {
        encoding: "utf8",
      });

      if (compiled.status !== 0) {
        throw new Error(`Could not compile preload: ${compiled.stderr}`);
      }

      const output = await Effect.runPromise(
        run(
          { program: "/bin/echo", args: ["inside"], env: { LD_PRELOAD: library } },
          { workspace: cwd, mode: "sandbox" },
        ),
      );

      if (output.exitCode !== 0) {
        throw new Error(`Sandbox failed: ${output.stderr}`);
      }

      expect(output.stdout).toBe("inside\n");
      expect(existsSync(insideMarker)).toBe(true);
      expect(existsSync(outsideMarker)).toBe(false);
    },
  );
});
