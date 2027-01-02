import { relative, resolve } from "node:path";

export const CLI = resolve(import.meta.dir, "../../src/index.ts");

const KEYRING_PRELOAD = resolve(
  import.meta.dir,
  "../../../runtime/_tests_/fixtures/secret-keyring-preload.ts",
);

interface Place {
  readonly cwd: string;
  readonly home: string;
  readonly keyringDir?: string;
}

/** Spawns the CLI with PATH and the fixture's own directories as its whole environment. */
export function spawnCli(
  { cwd, home, keyringDir }: Place,
  args: readonly string[],
  stdin: "ignore" | Uint8Array | ReadableStream<Uint8Array>,
) {
  // The same preload applies if this CLI starts a daemon in the fixture workspace.
  const bunOptions =
    keyringDir === undefined ? undefined : `--preload=${relative(cwd, KEYRING_PRELOAD)}`;

  return Bun.spawn([process.execPath, "--no-env-file", CLI, "--home", home, ...args], {
    cwd,
    env: {
      PATH: process.env.PATH,
      LANG: "C.UTF-8",
      HOME: cwd,
      TMPDIR: cwd,
      LOOPY_HOME: home,
      LOOPY_TEST_KEYRING_DIR: keyringDir,
      BUN_OPTIONS: bunOptions,
    },
    stdin,
    stdout: "pipe",
    stderr: "pipe",
  });
}

export async function capture(child: Bun.ReadableSubprocess) {
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);

  return { stdout, stderr, code };
}

export function cli(place: Place, ...args: string[]) {
  return capture(spawnCli(place, args, "ignore"));
}
