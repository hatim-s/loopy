import { constants } from "node:fs";
import { copyFile, mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ParserInput } from "@loopy/core";
import { Effect } from "effect";
import type { CommandExecutionError } from "../command-error";
import { macBundle } from "./bundle-darwin";
import { linuxBundle } from "./bundle-linux";
import { type BundleOptions, filesystem, removeScratch } from "./io";
import { sandboxTool } from "./tool";

export function withBundleSandbox(
  options: BundleOptions,
  execute: (launch: {
    program: string;
    args: string[];
  }) => Effect.Effect<ParserInput, CommandExecutionError>,
) {
  return Effect.acquireUseRelease(
    filesystem(() => mkdtemp(join(tmpdir(), "loopy-bundle-"))),
    (directory) =>
      Effect.exit(
        Effect.gen(function* () {
          const canonical = yield* filesystem(() => realpath(directory));
          const bundle = join(canonical, "bundle.js");
          // Bun enumerates bundle ancestors, so stage pinned bytes outside the daemon home.
          yield* filesystem(() => copyFile(options.bundle, bundle, constants.COPYFILE_EXCL));
          const [program, args] = yield* launcher({ ...options, bundle });

          return yield* execute({ program, args });
        }),
      ),
    removeScratch,
  ).pipe(Effect.flatMap((primary) => primary));
}

const launcher = Effect.fn(function* (options: BundleOptions) {
  const tool = yield* sandboxTool();
  const bun = yield* filesystem(() => realpath(process.execPath));

  return tool.kind === "linux"
    ? yield* linuxBundle(tool.bwrap, { ...options, bun })
    : yield* macBundle(tool.exec, { ...options, bun });
});
