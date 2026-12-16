import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { Effect } from "effect";
import type { CommandExecutionError } from "../command-error";
import { unstarted } from "../spawn";
import type { ProcessFilesystemError, SandboxOptions } from "./io";
import { filesystem } from "./io";
import { envExecArgs, packageDirectory, within } from "./paths";
import { sbpl } from "./tool";

export function macSandbox(
  exec: string,
  { program, workspace, env, scratch, helper, protectedHome, mode }: SandboxOptions,
) {
  return Effect.gen(function* (): Effect.fn.Return<
    [string, string[]],
    CommandExecutionError | ProcessFilesystemError
  > {
    const trailer = yield* envExecArgs(env, helper ?? program);

    const home = mode === "sandbox" ? yield* filesystem(() => realpath(homedir())) : undefined;

    const allowedPackage =
      home === undefined || within(workspace, program)
        ? undefined
        : yield* packageDirectory(program, home);

    const profile = yield* Effect.try({
      try: () =>
        [
          "(version 1)",
          mode === "full" ? "(allow default)" : "(deny default)",
          "(allow process-exec)",
          "(allow process-fork)",
          "(allow sysctl-read)",
          "(allow file-read*)",
          ...(home !== undefined && !within(workspace, home)
            ? [`(deny file-read* (subpath ${sbpl(home)}))`]
            : []),
          `(allow file-read* (subpath ${sbpl(workspace)}))`,
          `(allow file-read* (literal ${sbpl(program)}))`,
          ...(helper ? [`(allow file-read* (literal ${sbpl(helper)}))`] : []),
          ...(allowedPackage ? [`(allow file-read* (subpath ${sbpl(allowedPackage)}))`] : []),
          `(allow file-read* (subpath ${sbpl(scratch)}))`,
          `(allow file-write* (subpath ${sbpl(scratch)}))`,
          `(allow file-write* (subpath ${sbpl(workspace)}))`,
          '(allow file-write* (literal "/dev/null") (literal "/dev/tty"))',
          '(allow file-read* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty"))',
          `(deny file-read* file-write* (subpath ${sbpl(protectedHome)}))`,
          ...(mode === "full" ? [] : ["(deny network*)"]),
        ].join("\n"),
      catch: unstarted,
    });

    return [exec, ["-p", profile, ...trailer]];
  });
}
