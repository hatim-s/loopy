export type Snapshot = { path: string; contents: string }[];

export function snapshotFiles(snapshot: Snapshot) {
  return Object.fromEntries(snapshot.map(({ path, contents }) => [path, contents]));
}
