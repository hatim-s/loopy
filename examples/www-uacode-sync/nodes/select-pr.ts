import { uacodePrUrl } from "../../check-uacode-pr-url";
import { parsePullRequests, selectPullRequest } from "../publication";

export default function selectPr(input: { stdout: string; branchName: string; generated: string }) {
  const { stdout, branchName, generated } = input;
  const existing = selectPullRequest(parsePullRequests(stdout), branchName);

  return {
    branchName: existing?.headRefName ?? generated,
    existingUrl: existing ? uacodePrUrl(existing.url) : "",
  };
}
