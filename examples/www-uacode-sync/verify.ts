import { createHash } from "node:crypto";
import { object, parse, string } from "./json-edit";
import { snapshotFiles } from "./snapshot";
import { planSync, sourceFiles, targetFiles } from "./sync";

export function blobSha(contents: string) {
  const bytes = Buffer.from(contents);

  return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

function comparisonFiles(stdout: string) {
  const comparison = object(parse(stdout), "GitHub comparison");

  if (!Array.isArray(comparison.files) || comparison.files.length >= 300) {
    throw new Error(
      "Cannot verify a missing or truncated comparison. Review the generated branch manually.",
    );
  }

  return comparison.files.map((value) => {
    const file = object(value, "comparison file");

    return {
      path: string(file.filename, "comparison filename"),
      sha: string(file.sha, "comparison blob SHA"),
      status: string(file.status, "comparison status"),
    };
  });
}

export default function verifyExisting(input: {
  sha: string;
  tree: string;
  sourceSha: string;
  source: string;
  target: string;
  comparison: string;
}) {
  const { sha, tree, sourceSha, source, target, comparison } = input;

  const changes = planSync(
    snapshotFiles(source, sourceFiles),
    snapshotFiles(target, targetFiles),
    sourceSha,
  );

  const files = comparisonFiles(comparison);

  if (
    files.length !== changes.length ||
    new Set(files.map((file) => file.path)).size !== files.length ||
    files.some((file) => {
      const planned = changes.find((change) => change.path === file.path);

      return !planned || file.status !== "modified" || file.sha !== blobSha(planned.contents);
    })
  ) {
    throw new Error("Refusing to update a sync branch with manual tree edits. Review it manually.");
  }

  return { sha, tree };
}
