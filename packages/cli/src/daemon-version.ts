import type { readDaemonFile } from "@loopy/runtime/local";
import { Effect } from "effect";
import { loopyVersion } from "./entry";
import { CliError, cliIO } from "./errors";

type Published = NonNullable<ReturnType<typeof readDaemonFile>>;

let manifest: Promise<string> | undefined;

/** This CLI's package version, read once per process. */
export const cliVersion = cliIO(() => {
  manifest ??= loopyVersion();

  return manifest;
});

/** Why this CLI must not talk to a published daemon, or undefined when the versions match. */
export function versionRefusal(record: Pick<Published, "version">, version: string) {
  if (record.version === version) {
    return undefined;
  }

  const daemon =
    record.version === undefined ? "an older Loopy version" : `Loopy ${record.version}`;

  return `The daemon runs ${daemon} and this CLI is ${version}. Run loopy daemon restart.`;
}

/**
 * Refuses a daemon from another Loopy version. Its API and worker protocol may differ, so data
 * commands wait for a restart rather than fail later with a decode error.
 */
export const requireSameVersion = Effect.fn(function* (record: Published) {
  const refusal = versionRefusal(record, yield* cliVersion);

  if (refusal !== undefined) {
    return yield* new CliError({ message: refusal });
  }

  return record;
});
