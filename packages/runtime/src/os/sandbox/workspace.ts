import { homedir } from "node:os";
import type { ExecutionMode } from "@loopy/core";
import { canonicalPath } from "../fs";
import { within } from "./paths";

const ELSEWHERE = "Run loopy from a project directory or pass --cwd <project>.";

type WorkspaceOptions = { mode: ExecutionMode; loopyHome: string };

/** Check the path that the service will actually use, including relative paths and symlinks. */
export function checkedWorkspace(workspace: string, options: WorkspaceOptions) {
  const canonical = canonicalPath(workspace);

  return { canonical, refusal: refusalForPath(canonical, options) };
}

export function refusalForPath(canonical: string, { mode, loopyHome }: WorkspaceOptions) {
  if (within(canonicalPath(loopyHome), canonical)) {
    return `Workspace '${canonical}' is inside the Loopy home. ${ELSEWHERE}`;
  }

  // Sandbox steps may write anywhere inside their workspace, including a nested home.
  if (mode === "sandbox" && within(canonical, canonicalPath(homedir()))) {
    return `Sandbox mode cannot use '${canonical}' as its workspace because it holds your home directory. ${ELSEWHERE}`;
  }

  return undefined;
}
