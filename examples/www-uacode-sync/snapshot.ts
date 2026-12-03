import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export type Snapshot = { directory: string; hashes: string };

export function blobSha(bytes: Uint8Array) {
  return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

export function snapshotFiles({ directory, hashes }: Snapshot, paths: string[]) {
  const expected = hashes.trimEnd().split("\n");

  if (expected.length !== paths.length) {
    throw new Error("The pinned snapshot is missing blob digests. Retry the sync.");
  }

  return Object.fromEntries(
    paths.map((path, index) => {
      const body = readFileSync(join(directory, path));

      if (blobSha(body) !== expected[index]) {
        throw new Error(`Pinned snapshot file ${path} changed after download. Retry the sync.`);
      }

      return [path, body.toString("utf8")];
    }),
  );
}
