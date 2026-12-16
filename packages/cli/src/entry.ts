import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { isRecord, isString } from "@loopy/core";

// Source runs from packages/cli/src; the package build emits this file to dist/cli/src.
const built = import.meta.path.endsWith(".js");

const CLI_ENTRY = resolve(import.meta.dir, built ? "index.js" : "index.ts");

/** scripts/build.ts copies the dashboard build to dist/dashboard. */
export const DASHBOARD_ASSETS = resolve(
  import.meta.dir,
  built ? "../../dashboard" : "../../loopy/dist/dashboard",
);

/** The published package.json sits at the tarball root when built and in packages/loopy in source. */
const PACKAGE_JSON = resolve(
  import.meta.dir,
  built ? "../../../package.json" : "../../loopy/package.json",
);

export async function loopyVersion(): Promise<string> {
  const manifest: unknown = await Bun.file(PACKAGE_JSON).json();

  if (!isRecord(manifest) || !isString(manifest.version)) {
    throw new Error(`${PACKAGE_JSON} has no version string. Reinstall loopy.`);
  }

  return manifest.version;
}

type DaemonFlags = {
  readonly home: string;
  readonly cwd?: string;
  readonly port: number;
  readonly concurrency?: number;
  readonly leaseMs?: number;
};

/** The argv that starts `loopy daemon run`; autostart and the installed service both use it. */
export function daemonCommand(
  flags: DaemonFlags,
  paths = { executable: process.execPath, entry: CLI_ENTRY },
): [string, ...string[]] {
  const command: [string, ...string[]] = [
    paths.executable,
    "--no-env-file",
    paths.entry,
    "--home",
    flags.home,
  ];

  if (flags.cwd !== undefined) {
    command.push("--cwd", flags.cwd);
  }

  command.push("daemon", "run", "--port", String(flags.port));

  if (flags.concurrency !== undefined) {
    command.push("--concurrency", String(flags.concurrency));
  }

  if (flags.leaseMs !== undefined) {
    command.push("--lease-ms", String(flags.leaseMs));
  }

  return command;
}

export async function installedDaemonCommand(flags: DaemonFlags) {
  const [executable, entry] = await Promise.all([realpath(process.execPath), realpath(CLI_ENTRY)]);

  return daemonCommand(flags, { executable, entry });
}
