import { homedir } from "node:os";
import type { ExecutionMode } from "@loopy/core";
import { canonicalPath } from "../fs";
import { within } from "./paths";

const ELSEWHERE = "Run loopy from a project directory or pass --cwd <project>.";

/**
 * Explains why a run may not use a workspace, or returns undefined when it may. The paths may be
 * relative or symlinked. Sandbox mode lets steps write the whole workspace, so a workspace that
 * holds the user's home would expose files such as ~/.ssh and ~/.zshrc. No mode may run inside
 * the Loopy home, which holds every run's records, receipts and secrets.
 */
export function workspaceRefusal(
  workspace: string,
  { mode, loopyHome }: { mode: ExecutionMode; loopyHome: string },
): string | undefined {
  const canonical = canonicalPath(workspace);

  if (within(canonicalPath(loopyHome), canonical)) {
    return `Workspace '${canonical}' is inside the Loopy home. ${ELSEWHERE}`;
  }

  if (mode === "sandbox" && within(canonical, canonicalPath(homedir()))) {
    return `Sandbox mode cannot use '${canonical}' as its workspace because it holds your home directory. ${ELSEWHERE}`;
  }

  return undefined;
}
