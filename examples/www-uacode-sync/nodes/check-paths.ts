import { targetFiles } from "../sync";

export default function checkPaths({ diff }: { diff: { path: string; from?: string }[] }) {
  const paths = diff.flatMap((file) => (file.from ? [file.from, file.path] : [file.path]));

  if (paths.some((path) => !targetFiles.includes(path))) {
    throw new Error(
      "Sync changed an unapproved path. Inspect the generated worktree before retrying.",
    );
  }

  return null;
}
