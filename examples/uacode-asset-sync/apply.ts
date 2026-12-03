import {
  branch,
  code,
  eq,
  fail,
  finally_,
  format,
  git,
  type Json,
  lte,
  type Ref,
  sh,
  size,
  subgraph,
} from "loopy";
import { codexExec } from "../codex";
import { readRetry, readTimeout, writeRetry, writeTimeout } from "../options";

import { pushUacode } from "../uacode-push";
import { removeWorktree, reserveWorktree } from "../worktree";

const publish = subgraph(
  "publish",
  (
    request: Ref<Json>,
    cwd: Ref<string>,
    branchName: Ref<string>,
    baseRef: Ref<string>,
    title: Ref<string>,
    files: Ref<string[]>,
  ) => {
    const body = code("pr-body", {
      in: { request, files },
      out: { kind: "value", type: "string" },
      module: "./nodes/pr-body.ts",
    });

    sh(["git", "add", "--", files], {
      cwd,
      label: "stage",
      retry: writeRetry,
      timeout: writeTimeout,
    });
    git.commit(
      { flags: { message: title } },
      { cwd, label: "commit", retry: writeRetry, timeout: writeTimeout },
    );
    pushUacode(
      cwd,
      format("HEAD:refs/heads/{branchName}", { branchName }),
      format("--force-with-lease=refs/heads/{branchName}:", { branchName }),
    );

    const result = sh(
      [
        "gh",
        "pr",
        "create",
        "--repo",
        "unify-apps/uacode",
        "--base",
        baseRef,
        "--head",
        branchName,
        "--title",
        title,
        "--body",
        body,
      ],
      { cwd, label: "create-pr", retry: writeRetry, timeout: writeTimeout },
    );

    return code("check-pr-url", {
      in: { stdout: result.get("stdout") },
      out: { kind: "value", type: "string" },
      module: "../check-uacode-pr-url.ts",
    });
  },
);

const inspectChanges = subgraph(
  "inspect",
  (request: Ref<Json>, cwd: Ref<string>, base: Ref<string>) => {
    const head = git.revParse(
      { args: ["HEAD"] },
      { cwd, label: "head", retry: readRetry, timeout: readTimeout },
    );

    branch(eq(head, base), {
      yes: () => null,
      no: () => fail("Sync changed HEAD. Leave all changes uncommitted for Loopy to publish."),
    });
    sh(["git", "diff", "--check"], {
      cwd,
      label: "diff-check",
      retry: readRetry,
      timeout: readTimeout,
    });

    const diff = git.diffNames(
      {},
      { cwd, label: "diff-paths", retry: readRetry, timeout: readTimeout },
    );

    const status = git.status(
      { flags: { untrackedFiles: "all" } },
      {
        cwd,
        label: "status",
        retry: readRetry,
        timeout: readTimeout,
      },
    );

    return code("check-changes", {
      in: { request, diff, status },
      out: { kind: "value", type: "string[]" },
      module: "./nodes/inspect.ts",
    });
  },
);

export const apply = subgraph(
  "apply-assets",
  (
    request: Ref<Json>,
    repository: Ref<string>,
    base: Ref<string>,
    baseRef: Ref<string>,
    title: Ref<string>,
    branchName: Ref<string>,
    worktree: Ref<string>,
    prompt: Ref<string>,
  ) => {
    const cwd = reserveWorktree(repository, worktree);

    return finally_(
      () => {
        git.worktree.add(
          { args: [cwd, base], flags: { detach: true } },
          { cwd: repository, label: "create-worktree", retry: writeRetry, timeout: writeTimeout },
        );

        const result = codexExec(
          {
            args: ["-"],
            flags: { dangerouslyBypassApprovalsAndSandbox: true, ephemeral: true, cd: cwd },
          },
          { cwd, label: "codex-sync", stdin: prompt, retry: writeRetry, timeout: "1h" },
        );

        const summary = code("apply-summary", {
          in: { request, stdout: result.get("stdout") },
          out: { kind: "record", fields: { proposedFiles: "string[]", checks: "string[]" } },
          module: "./nodes/summary.ts",
        });

        const files = inspectChanges(request, cwd, base);

        const prUrl = branch(lte(size(files), 0), {
          yes: () => null,
          no: () => publish(request, cwd, branchName, baseRef, title, files),
        });

        return {
          base,
          branch: branchName,
          files,
          dryRun: false,
          prUrl,
          proposedFiles: summary.get("proposedFiles"),
          checks: summary.get("checks"),
        };
      },
      () => removeWorktree(repository, cwd),
    );
  },
);
