import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { generatedBranch, targetIdentity } from "../publication";
import { blobSha, type Snapshot, snapshotFiles } from "../snapshot";
import { planSync, sourceFiles, targetFiles } from "../sync";

export default function plan(input: {
  branchName: string;
  sourceSha: string;
  source: Snapshot;
  target: Snapshot;
  scratch: string;
  dryRun: boolean;
}) {
  const { branchName, sourceSha, source, target, scratch, dryRun } = input;

  const changes = planSync(
    snapshotFiles(source, sourceFiles),
    snapshotFiles(target, targetFiles),
    sourceSha,
  );

  const edits = join(scratch, "edits", targetIdentity(branchName));

  if (!dryRun) {
    for (const { path, contents } of changes) {
      const file = join(edits, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, contents);
    }
  }

  return {
    branchName: generatedBranch(branchName),
    changed: changes.map(({ path }) => path),
    edits,
    blobs: changes.map(({ path, contents }) => ({ path, hash: blobSha(Buffer.from(contents)) })),
  };
}
