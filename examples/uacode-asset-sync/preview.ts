import { branch, code, eq, fail, git, type Json, log, type Ref, sh, subgraph } from "loopy";
import { codexExec } from "../codex";
import { readRetry, readTimeout, writeRetry } from "../options";

const snapshot = subgraph("snapshot", (cwd: Ref<string>) => {
  const diff = git.diff.raw({}, { cwd, label: "diff", retry: readRetry, timeout: readTimeout });

  const status = git.status(
    { flags: { untrackedFiles: "all" } },
    {
      cwd,
      label: "status",
      retry: readRetry,
      timeout: readTimeout,
    },
  );

  return { diff: diff.get("stdout"), status };
});

export const preview = subgraph(
  "preview",
  (request: Ref<Json>, cwd: Ref<string>, base: Ref<string>, prompt: Ref<string>) => {
    log("Dry run: skip worktree creation, apply, staging, commit, push, PR and cleanup.");
    const before = snapshot(cwd);

    const result = codexExec(
      { args: ["-"], flags: { sandbox: "read-only", ephemeral: true, cd: cwd } },
      { cwd, label: "codex-preview", stdin: prompt, retry: writeRetry, timeout: "1h" },
    );

    const after = snapshot(cwd);

    const head = git.revParse(
      { args: ["HEAD"] },
      {
        cwd,
        label: "check-head",
        retry: readRetry,
        timeout: readTimeout,
      },
    );

    branch(eq(head, base), {
      yes: () => null,
      no: () => fail("Preview changed the source checkout. Inspect it before continuing."),
    });
    code("check-preview", {
      in: { before, after },
      out: { kind: "value", type: "json" },
      module: "./nodes/check-preview.ts",
    });
    sh(["git", "diff", "--check"], {
      cwd,
      label: "diff-check",
      retry: readRetry,
      timeout: readTimeout,
    });

    const summary = code("preview-summary", {
      in: { request, stdout: result.get("stdout") },
      out: { kind: "record", fields: { proposedFiles: "string[]", checks: "string[]" } },
      module: "./nodes/summary.ts",
    });

    return {
      base,
      branch: null,
      files: [],
      dryRun: true,
      prUrl: null,
      proposedFiles: summary.get("proposedFiles"),
      checks: summary.get("checks"),
    };
  },
);
