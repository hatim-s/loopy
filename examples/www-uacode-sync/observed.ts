import { code, format, type Ref, sh, subgraph } from "loopy";
import { readRetry, readTimeout } from "../options";
import { readSnapshot } from "./github";

export const verifyExisting = subgraph(
  "verify-existing",
  ({
    sha,
    branchName,
    targetBranch,
    sourcePaths,
    targetPaths,
    scratch,
  }: {
    sha: Ref<string>;
    branchName: Ref<string>;
    targetBranch: Ref<string>;
    sourcePaths: Ref<string[]>;
    targetPaths: Ref<string[]>;
    scratch: Ref<string>;
  }) => {
    const commit = sh(["gh", "api", format("repos/unify-apps/uacode/git/commits/{sha}", { sha })], {
      label: "read-commit",
      retry: readRetry,
      timeout: readTimeout,
    });

    const metadata = code("commit-metadata", {
      in: { stdout: commit.get("stdout"), branchName, targetBranch },
      out: { kind: "record", fields: { source: "string", base: "string", tree: "string" } },
      module: "./nodes/commit-metadata.ts",
    });

    const sourceSha = metadata.get("source");
    const base = metadata.get("base");
    const source = readSnapshot("www", sourceSha, sourcePaths, scratch);
    const target = readSnapshot("uacode", base, targetPaths, scratch);

    const comparison = sh(
      [
        "gh",
        "api",
        format("repos/unify-apps/uacode/compare/{base}...{sha}", { base, sha }),
        "--jq",
        "{files: [.files[] | {filename, status, sha}]}",
      ],
      {
        label: "read-comparison",
        retry: readRetry,
        timeout: readTimeout,
      },
    );

    return code("check-comparison", {
      in: {
        sha,
        tree: metadata.get("tree"),
        sourceSha,
        source,
        target,
        comparison: comparison.get("stdout"),
      },
      out: { kind: "record", fields: { sha: "string", tree: "string" } },
      module: "./verify.ts",
    });
  },
);
