import { isLegacyBranch, parseCommit } from "../publication";
import { syncMetadata } from "../sync";

export default function commitMetadata(input: {
  stdout: string;
  branchName: string;
  targetBranch: string;
}) {
  const { stdout, branchName, targetBranch } = input;
  const { message, tree } = parseCommit(stdout);
  const { source, base, target } = syncMetadata(message);

  // A separator in a legacy name could represent a literal hyphen, slash, dot or underscore.
  const uniqueLegacy =
    target === undefined &&
    /^[A-Za-z0-9]+$/.test(targetBranch) &&
    isLegacyBranch(branchName, targetBranch);

  if (target !== targetBranch && !uniqueLegacy) {
    throw new Error(
      `Cannot prove the sync branch belongs to target ${targetBranch}. Inspect the branch and its open PR before retrying.`,
    );
  }

  return { source, base, tree };
}
