import { type DiffEntry, diffPaths } from "../../diff-paths";
import { targetFiles } from "../sync";

export default function checkPaths({ diff }: { diff: DiffEntry[] }) {
  const paths = diffPaths(diff);

  if (paths.some((path) => !targetFiles.includes(path))) {
    throw new Error(
      "Sync changed an unapproved path. Inspect the generated worktree before retrying.",
    );
  }

  return null;
}
