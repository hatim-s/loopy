import type { LoopyView } from "@loopy/contract";

/**
 * The directory a new run or schedule should use. Without a workspace in the request the daemon
 * falls back to its own working directory, which for an installed service is the Loopy home, so
 * the dashboard always sends one. The latest run's workspace is the best guess it has.
 */
export function suggestedWorkspace(loopy: Pick<LoopyView, "lastRun">): string {
  return loopy.lastRun?.workspace ?? "";
}

export type WorkspaceText = { valid: true; path: string } | { valid: false; issue: string };

/** A relative path would resolve against the daemon's directory, not the reader's. */
export function parseWorkspace(text: string): WorkspaceText {
  const path = text.trim();

  if (path === "") {
    return { valid: false, issue: "Enter the directory the run works in." };
  }

  if (!path.startsWith("/")) {
    return { valid: false, issue: "Enter an absolute path, starting with /." };
  }

  return { valid: true, path };
}
