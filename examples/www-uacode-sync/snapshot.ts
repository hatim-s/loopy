import { readFileSync } from "node:fs";
import { join } from "node:path";

export function snapshotFiles(directory: string, paths: string[]) {
  return Object.fromEntries(
    paths.map((path) => [path, readFileSync(join(directory, path), "utf8")]),
  );
}
