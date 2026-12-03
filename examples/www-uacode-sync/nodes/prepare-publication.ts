import { pullRequestBody, syncCommitMessage } from "../sync";

export default function preparePublication(input: {
  repository: string;
  id: string;
  branchName: string;
  targetBranch: string;
  sourceSha: string;
  base: string;
  changed: string[];
  observed: { sha: string; tree: string } | null;
}) {
  const { repository, id, branchName, targetBranch, sourceSha, base, changed, observed } = input;

  return {
    cwd: `${repository}-loopy-${id}-${targetBranch.replaceAll("/", "-")}`,
    checkout: observed?.sha ?? base,
    observedTree: observed?.tree ?? "",
    refspec: `HEAD:refs/heads/${branchName}`,
    message: syncCommitMessage(sourceSha, base),
    title: `Sync www agent assets (${sourceSha.slice(0, 8)})`,
    body: pullRequestBody(sourceSha, base, changed),
  };
}
