import type { ParserInput } from "loopy";
import { isGitSha } from "../sha";

export default function parseRemoteSha({ exitCode, stdout, stderr }: ParserInput) {
  if (exitCode !== 0) {
    if (/\(HTTP 404\)/.test(stderr)) {
      return { found: false, sha: "" };
    }

    throw new Error("GitHub ref lookup failed. Inspect stderr and retry the read.");
  }

  const sha = stdout.trim();

  if (!isGitSha(sha)) {
    throw new Error(
      "GitHub returned an invalid commit SHA. Verify the requested repository and ref.",
    );
  }

  return { found: true, sha };
}
