type PlannedBlob = { path: string; hash: string };

export default function checkStagedBlobs(input: { raw: string; blobs: PlannedBlob[] }) {
  const { raw, blobs } = input;
  const expected = new Map(blobs.map(({ path, hash }) => [path, hash]));
  const fields = raw.split("\0");

  for (let index = 0; index < fields.length - 1; index += 2) {
    const metadata = fields[index] ?? "";
    const path = fields[index + 1] ?? "";
    const match = /^:(100644|100755) \1 [0-9a-f]{40} ([0-9a-f]{40}) M$/.exec(metadata);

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
