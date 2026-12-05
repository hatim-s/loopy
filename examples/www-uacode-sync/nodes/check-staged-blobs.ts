import { GIT_SHA_PATTERN } from "../sha";

type PlannedBlob = { path: string; hash: string };

const stagedBlobPattern = new RegExp(
  `^:(100644|100755) \\1 ${GIT_SHA_PATTERN} (${GIT_SHA_PATTERN}) M$`,
);

export default function checkStagedBlobs(input: { raw: string; blobs: PlannedBlob[] }) {
  const { raw, blobs } = input;
  const expected = new Map(blobs.map(({ path, hash }) => [path, hash]));
  const fields = raw.split("\0");

  for (let index = 0; index < fields.length - 1; index += 2) {
    const metadata = fields[index] ?? "";
    const path = fields[index + 1] ?? "";
    const match = stagedBlobPattern.exec(metadata);

    if (!match || expected.get(path) !== match[2]) {
      throw new Error(`Staged file ${path} differs from the recorded sync plan. Retry the sync.`);
    }

    expected.delete(path);
  }

  if (fields.at(-1) !== "" || expected.size > 0) {
    throw new Error(
      "Staged changes are missing files from the recorded sync plan. Retry the sync.",
    );
  }

  return null;
}
