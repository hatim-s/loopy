import {
  and,
  branch,
  code,
  eq,
  fail,
  finally_,
  format,
  git,
  log,
  loopy,
  lte,
  map,
  ne,
  sh,
  size,
  uuid,
} from "loopy";
import { readRetry, readTimeout } from "../options";
import { requireUacodeOrigin } from "../uacode-origin";
import { readSnapshot, remoteSha, requireRef } from "./github";
import { verifyExisting } from "./observed";
import { publishBranch } from "./publish";

export default loopy("www-uacode-sync", {
  description: "Copy www prompts and skills into uacode assets and open a PR per changed branch.",
  mode: "full",
  input: {
    repository: "string",
    dryRun: "boolean",
    "sourceRef?": "string",
    "targetBranches?": "string",
  },
  run: ({ input }) => {
    const options = code("validate-options", {
      in: { input },
      out: {
        kind: "record",
        fields: {
          repository: "string",
          dryRun: "boolean",
          sourceRef: "string",
          targetBranches: "string[]",
          sourceFiles: "string[]",
          targetFiles: "string[]",
        },
      },
      module: "./nodes/options.ts",
    });

    const repository = options.get("repository");
    const dryRun = options.get("dryRun");

    const top = git.revParse(
      { flags: { showToplevel: true } },
      {
        cwd: repository,
        label: "checkout-root",
        retry: readRetry,
        timeout: readTimeout,
      },
    );

    code("check-checkout-root", {
      in: { repository, top },
      out: { kind: "value", type: "json" },
      module: "./nodes/check-root.ts",
    });
    requireUacodeOrigin(repository);
    const sourceSha = requireRef("www", options.get("sourceRef"));
    const sourcePaths = options.get("sourceFiles");
    const targetPaths = options.get("targetFiles");

    const runDirectory = code("create-scratch", {
      in: {},
      out: { kind: "value", type: "string" },
      module: "./nodes/create-scratch.ts",
    });

    // Git excludes .git paths even when the bundle workspace is a linked checkout.
    const scratch = format("{runDirectory}/.git", { runDirectory });

    return finally_(
      () => {
        const source = readSnapshot("www", sourceSha, sourcePaths, scratch);
        const id = uuid();

        const results = map(
          options.get("targetBranches"),
          (targetBranch) => {
            const base = requireRef("uacode", targetBranch);
            const target = readSnapshot("uacode", base, targetPaths, scratch);

            const plan = code("plan-sync", {
              in: { sourceSha, branchName: targetBranch, source, target, scratch, dryRun },
              out: {
                kind: "record",
                fields: {
                  branchName: "string",
                  changed: "string[]",
                  edits: "string",
                  blobs: "json[]",
                },
              },
              module: "./nodes/plan.ts",
            });

            const changed = plan.get("changed");
            const generated = plan.get("branchName");

            return branch(lte(size(changed), 0), {
              yes: () => {
                log(format("no changes on {targetBranch}", { targetBranch }));

                return {
                  branch: targetBranch,
                  branchName: generated,
                  base,
                  changed,
                  pullRequest: null,
                };
              },
              no: () => {
                const listed = sh(
                  [
                    "gh",
                    "pr",
                    "list",
                    "--repo",
                    "unify-apps/uacode",
                    "--base",
                    targetBranch,
                    "--state",
                    "open",
                    "--limit",
                    "500",
                    "--json",
                    "url,headRefName,isCrossRepository",
                  ],
                  { label: "list-open-prs", retry: readRetry, timeout: readTimeout },
                );

                const selected = code("select-pr", {
                  in: { stdout: listed.get("stdout"), branchName: targetBranch, generated },
                  out: { kind: "record", fields: { branchName: "string", existingUrl: "string" } },
                  module: "./nodes/select-pr.ts",
                });

                const branchName = selected.get("branchName");
                const existingUrl = selected.get("existingUrl");
                const remote = remoteSha("uacode", branchName);
                const found = remote.get("found");

                const observed = branch(eq(found, true), {
                  yes: () =>
                    verifyExisting({
                      sha: remote.get("sha"),
                      branchName,
                      targetBranch,
                      sourcePaths,
                      targetPaths,
                      scratch,
                    }),
                  no: () => null,
                });

                branch(and(ne(existingUrl, ""), eq(found, false)), {
                  yes: () =>
                    fail(
                      "The open sync PR has no remote branch. Restore or close the PR before retrying.",
                    ),
                  no: () => null,
                });

                const pullRequest = branch(eq(dryRun, true), {
                  yes: () => {
                    log(
                      "Dry run: skip fetch, worktree creation, checkout edits, staging, commit, push and PR writes.",
                      {
                        branch: targetBranch,
                      },
                    );

                    return branch(eq(existingUrl, ""), { yes: () => null, no: () => existingUrl });
                  },
                  no: () =>
                    publishBranch({
                      repository,
                      id,
                      base,
                      targetBranch,
                      branchName,
                      sourceSha,
                      changed,
                      edits: plan.get("edits"),
                      blobs: plan.get("blobs"),
                      targetPaths,
                      observed,
                      hasObserved: found,
                      existingUrl,
                    }),
                });

                return { branch: targetBranch, branchName, base, changed, pullRequest };
              },
            });
          },
          { concurrency: 1, onError: "fail" },
        );

        log("Prompt and skill synchronization completed.", { dryRun });

        return { sourceSha, dryRun, results };
      },
      () =>
        code("remove-scratch", {
          in: { scratch: runDirectory },
          out: { kind: "value", type: "json" },
          module: "./nodes/remove-scratch.ts",
        }),
    );
  },
});
