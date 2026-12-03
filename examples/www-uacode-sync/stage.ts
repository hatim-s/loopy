import { code, git, type Ref, sh, subgraph } from "loopy";
import { readRetry, readTimeout, writeRetry, writeTimeout } from "../options";

export const stage = subgraph(
  "stage",
  ({ cwd, base, paths }: { cwd: Ref<string>; base: Ref<string>; paths: Ref<string[]> }) => {
    const diff = git.diffNames(
      { revisions: [base] },
      {
        cwd,
        label: "diff-paths",
        retry: readRetry,
        timeout: readTimeout,
      },
    );

    code("check-paths", {
      in: { diff },
      out: { kind: "value", type: "json" },
      module: "./nodes/check-paths.ts",
    });
    sh(["git", "diff", "--check", base], {
      cwd,
      label: "diff-check",
      retry: readRetry,
      timeout: readTimeout,
    });
    sh(["git", "add", "--", paths], {
      cwd,
      label: "stage-assets",
      retry: writeRetry,
      timeout: writeTimeout,
    });

    const tree = sh(["git", "write-tree"], {
      cwd,
      label: "write-tree",
      retry: writeRetry,
      timeout: writeTimeout,
    });

    return code("tree-sha", {
      in: { stdout: tree.get("stdout") },
      out: { kind: "value", type: "string" },
      module: "./nodes/trim.ts",
    });
  },
);
