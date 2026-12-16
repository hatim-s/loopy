import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join, relative, sep } from "node:path";
import { Effect } from "effect";
import type { CommandExecutionError } from "../command-error";
import { unstarted } from "../spawn";
import type { ProcessFilesystemError, SandboxOptions } from "./io";
import { filesystem, isDirectory } from "./io";
import { envExecArgs, packageDirectory, within } from "./paths";

type MountPlan = { args: string[]; tmpfs: string[]; created: Set<string> };

function tmpfsOver(plan: MountPlan, path: string): string | undefined {
  return plan.tmpfs.find((mask) => within(mask, path));
}

/** Mount points under a tmpfs must be created inside it before binding. */
function planDirectories(plan: MountPlan, base: string, target: string, includeTarget: boolean) {
  const parts = relative(base, target).split(sep).filter(Boolean);
  let path = base;

  for (const part of includeTarget ? parts : parts.slice(0, -1)) {
    path = join(path, part);

    if (plan.created.has(path)) {
      continue;
    }

    plan.args.push("--dir", path);
    plan.created.add(path);
  }
}

function prepareUnderTmpfs(plan: MountPlan, target: string, includeTarget: boolean): boolean {
  const mask = tmpfsOver(plan, target);

  if (!mask) {
    return false;
  }

  planDirectories(plan, mask, target, includeTarget);

  return true;
}

function hideHome(plan: MountPlan, home: string): void {
  if (plan.tmpfs.includes(home)) {
    return;
  }

  prepareUnderTmpfs(plan, home, true);
  plan.args.push("--tmpfs", home);
  // Home goes first so a workspace under it is created relative to the home tmpfs.
  plan.tmpfs.unshift(home);
}

function programMountOf(program: string, workspace: string, home: string) {
  return Effect.gen(function* () {
    if (within(workspace, program) || !within(home, program)) {
      return undefined;
    }

    return (yield* packageDirectory(program, home)) ?? program;
  });
}

function bindProgram(
  plan: MountPlan,
  paths: { program: string; workspace: string; home: string; helper?: string },
) {
  return Effect.gen(function* () {
    const { program, workspace, home, helper } = paths;
    const { args } = plan;
    const programMount = yield* programMountOf(program, workspace, home);
    prepareUnderTmpfs(plan, workspace, true);

    if (programMount) {
      prepareUnderTmpfs(plan, programMount, yield* isDirectory(programMount));
      args.push("--ro-bind", programMount, programMount);
    }

    const helperCovered =
      !helper || within(workspace, helper) || Boolean(programMount && within(programMount, helper));

    if (helper && !helperCovered && prepareUnderTmpfs(plan, helper, false)) {
      args.push("--ro-bind", helper, helper);
    }
  });
}

export function linuxSandbox(
  bwrap: string,
  { program, workspace, cwd, env, scratch, helper, protectedHome, mode }: SandboxOptions,
) {
  return Effect.gen(function* (): Effect.fn.Return<
    [string, string[]],
    CommandExecutionError | ProcessFilesystemError
  > {
    const trailer = yield* envExecArgs(env, helper ?? program);

    if (mode === "full") {
      return [
        bwrap,
        [
          "--die-with-parent",
          "--unshare-all",
          "--share-net",
          "--bind",
          "/",
          "/",
          "--tmpfs",
          protectedHome,
          "--remount-ro",
          protectedHome,
          "--proc",
          "/proc",
          "--dev",
          "/dev",
          "--chdir",
          cwd,
          "--",
          ...trailer,
        ],
      ];
    }

    const home = yield* filesystem(() => realpath(homedir()));

    if (home === "/") {
      return yield* Effect.fail(
        unstarted(new Error("Sandbox mode requires a private home directory.")),
      );
    }

    const args = ["--die-with-parent", "--new-session", "--unshare-all", "--ro-bind", "/", "/"];
    args.push("--tmpfs", "/tmp", "--proc", "/proc", "--dev", "/dev");
    const tmpfs = ["/tmp"];

    // Some Linux environments have no /run mount.
    if (yield* isDirectory("/run")) {
      args.push("--tmpfs", "/run");
      tmpfs.push("/run");
    }

    const plan: MountPlan = { args, tmpfs, created: new Set() };
    hideHome(plan, home);

    yield* bindProgram(plan, { program, workspace, home, helper });
    prepareUnderTmpfs(plan, scratch, true);
    args.push("--bind", scratch, scratch, "--bind", workspace, workspace);

    args.push("--tmpfs", protectedHome, "--remount-ro", protectedHome);

    args.push("--chdir", cwd, "--", ...trailer);

    return [bwrap, args];
  });
}
