import { dirname } from "node:path";
import { Effect } from "effect";
import type { CommandExecutionError } from "../command-error";
import { unstarted } from "../spawn";
import { type BundleSandboxOptions, bundleCommand } from "./io";
import { sbpl as quote } from "./tool";

export function macBundle(
  exec: string,
  { bundle, workspace, bun, network, home }: BundleSandboxOptions,
): Effect.Effect<[string, string[]], CommandExecutionError> {
  return Effect.try({
    try: (): [string, string[]] => {
      const directories = new Set<string>();

      for (const path of [bundle, bun, workspace]) {
        for (let parent = dirname(path); ; parent = dirname(parent)) {
          directories.add(parent);

          if (parent === "/") {
            break;
          }
        }
      }

      const profile = [
        "(version 1)",
        "(deny default)",
        "(allow process-exec)",
        "(allow process-fork)",
        "(allow sysctl-read)",
        // Bun resolves the executable and bundle by reading their ancestor directories.
        "(allow file-read-metadata)",
        `(allow file-read-data ${[...directories].map((path) => `(literal ${quote(path)})`).join(" ")})`,
        `(allow file-read* (literal ${quote(bundle)}) (literal ${quote(bun)}) (subpath ${quote(workspace)}) (subpath "/usr/share/icu") (subpath "/usr/lib") (subpath "/System/Library") (subpath "/private/var/db/dyld") (subpath "/private/var/db/timezone"))`,
        `(allow file-write* (subpath ${quote(workspace)}) (literal "/dev/null"))`,
        '(allow file-read* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/urandom") (literal "/dev/random"))',
        `(deny file-write* (subpath ${quote(dirname(bundle))}))`,
        ...(home === null ? [] : [`(deny file-read* file-write* (subpath ${quote(home)}))`]),
        network ? "(allow network*)" : "(deny network*)",
      ].join("\n");

      return [exec, ["-p", profile, ...bundleCommand(bun, bundle)]];
    },
    catch: unstarted,
  });
}
