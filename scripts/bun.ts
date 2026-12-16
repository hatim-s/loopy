import { resolve } from "node:path";

export const root = resolve(import.meta.dir, "..");

export async function runBun(
  args: readonly string[],
  options: { cwd?: string; errorMessage?: string } = {},
) {
  const child = Bun.spawn([process.execPath, ...args], {
    cwd: options.cwd ?? root,
    stdout: "inherit",
    stderr: "inherit",
  });

  if ((await child.exited) !== 0) {
    throw new Error(options.errorMessage ?? `Failed: bun ${args.join(" ")}`);
  }
}
