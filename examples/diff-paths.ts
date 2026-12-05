export type DiffEntry = { path: string; from?: string };

export function diffPaths(diff: readonly DiffEntry[]) {
  return diff.flatMap((file) => (file.from ? [file.from, file.path] : [file.path]));
}
