import { changedFiles } from "../prompt";
import type { Request } from "../request";

type Status = {
  branch: string | null;
  staged: unknown[];
  conflicts: unknown[];
  untracked: string[];
};

export default function inspect(input: {
  request: Request;
  status: Status;
  diff: { path: string; from?: string }[];
}) {
  const { request, status, diff } = input;

  if (status.staged.length || status.conflicts.length || status.branch !== null) {
    throw new Error(
      "Sync must keep its detached HEAD and leave changes unstaged and without conflicts. Restore the detached checkout and unstage or resolve changes before retrying.",
    );
  }

  return changedFiles(
    [
      ...new Set([
        ...diff.flatMap((file) => (file.from ? [file.from, file.path] : [file.path])),
        ...status.untracked,
      ]),
    ],
    request,
  );
}
