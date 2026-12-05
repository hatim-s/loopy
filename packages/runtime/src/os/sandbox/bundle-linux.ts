import { Effect } from "effect";
import type { CommandExecutionError } from "../command-error";
import {
  type BundleSandboxOptions,
  bundleCommand,
  isDirectory,
  type ProcessFilesystemError,
} from "./io";

export function linuxBundle(
  bwrap: string,
  { bundle, workspace, bun, network, home }: BundleSandboxOptions,
) {
  return Effect.gen(function* (): Effect.fn.Return<
    [string, string[]],
    CommandExecutionError | ProcessFilesystemError
  > {
    const args = ["--die-with-parent", "--unshare-all", "--cap-drop", "ALL"];

    if (network) {
      args.push("--share-net");
    }

    for (const directory of ["/usr/lib", "/lib", "/lib64"]) {
      if (yield* isDirectory(directory)) {
        args.push("--ro-bind", directory, directory);
      }
    }

    args.push(
      "--bind",
      workspace,
      workspace,
      ...(home === null ? [] : ["--perms", "0111", "--tmpfs", home]),
      "--ro-bind",
      bun,
      bun,
      "--ro-bind",
      bundle,
      bundle,
      ...(home === null ? [] : ["--remount-ro", home]),
      "--dev",
      "/dev",
      "--proc",
      "/proc",
      "--remount-ro",
      "/",
      "--chdir",
      workspace,
      "--",
      ...bundleCommand(bun, bundle),
    );

    return [bwrap, args];
  });
}
