import {
  branch,
  code,
  eq,
  finally_,
  format,
  git,
  type Json,
  log,
  map,
  ne,
  or,
  type Ref,
  sh,
  subgraph,
} from "loopy";
import { writeRetry, writeTimeout } from "../options";
import { pushUacode } from "../uacode-push";
import { removeWorktree, reserveWorktree } from "../worktree";
import { stage } from "./stage";

const updatePullRequest = subgraph(
  "pull-request",
  ({
    cwd,
    base,
    head,
    title,
    body,
    url,
  }: {
    cwd: Ref<string>;
    base: Ref<string>;
    head: Ref<string>;
    title: Ref<string>;
    body: Ref<string>;
    url: Ref<string>;
  }) =>
    branch(eq(url, ""), {
      yes: () => {
        const created = sh(
          [
            "gh",
            "pr",
            "create",
            "--repo",
            "unify-apps/uacode",
            "--base",
            base,
            "--head",
            head,
            "--title",
            title,
            "--body",
            body,
          ],
          { cwd, label: "create-pr", retry: writeRetry, timeout: writeTimeout },
        );

        const createdUrl = code("check-pr-url", {
          in: { stdout: created.get("stdout") },
          out: { kind: "value", type: "string" },
          module: "../check-uacode-pr-url.ts",
        });

        log("PR created.", { url: createdUrl });

        return createdUrl;
      },
      no: () => {
        sh(
          [
            "gh",
            "pr",
            "edit",
            url,
            "--repo",
            "unify-apps/uacode",
            "--title",
            title,
            "--body",
            body,
          ],
          { cwd, label: "edit-pr", retry: writeRetry, timeout: writeTimeout },
        );
        log("PR updated.", { url });

        return url;
      },
    }),
);

export const publishBranch = subgraph(
  "publish-branch",
  ({
    repository,
    id,
    base,
    targetBranch,
    branchName,
    sourceSha,
    changed,
    edits,
    targetPaths,
    observed,
    hasObserved,
    existingUrl,
  }: {
    repository: Ref<string>;
    id: Ref<string>;
    base: Ref<string>;
    targetBranch: Ref<string>;
    branchName: Ref<string>;
    sourceSha: Ref<string>;
    changed: Ref<string[]>;
    edits: Ref<string>;
    targetPaths: Ref<string[]>;
    observed: Ref<Json>;
    hasObserved: Ref<boolean>;
    existingUrl: Ref<string>;
  }) => {
    const publication = code("prepare-publication", {
      in: { repository, id, base, targetBranch, branchName, sourceSha, changed, observed },
      out: {
        kind: "record",
        fields: {
          cwd: "string",
          checkout: "string",
          observedTree: "string",
          refspec: "string",
          lease: "string",
          message: "string",
          title: "string",
          body: "string",
        },
      },
      module: "./nodes/prepare-publication.ts",
    });

    const checkout = publication.get("checkout");
    git.fetch(
      { args: ["origin", base] },
      {
        cwd: repository,
        label: "fetch-base",
        retry: writeRetry,
        timeout: writeTimeout,
      },
    );
    branch(eq(hasObserved, true), {
      yes: () =>
        git.fetch(
          { args: ["origin", checkout] },
          {
            cwd: repository,
            label: "fetch-observed",
            retry: writeRetry,
            timeout: writeTimeout,
          },
        ),
      no: () => null,
    });
    const cwd = reserveWorktree(repository, publication.get("cwd"));

    return finally_(
      () => {
        git.worktree.add(
          { args: [cwd, checkout], flags: { detach: true } },
          { cwd: repository, label: "create-worktree", retry: writeRetry, timeout: writeTimeout },
        );
        branch(eq(hasObserved, true), {
          yes: () => {
            sh(["git", "merge", "--no-commit", "--no-ff", "-s", "ours", base], {
              cwd,
              label: "merge-base",
              retry: writeRetry,
              timeout: writeTimeout,
            });

            return sh(["git", "read-tree", "--reset", "-u", base], {
              cwd,
              label: "reset-to-base-tree",
              retry: writeRetry,
              timeout: writeTimeout,
            });
          },
          no: () => null,
        });
        map(
          changed,
          (path) => {
            sh(["cp", "--", format("{edits}/{path}", { edits, path }), path], {
              cwd,
              label: "write-asset",
              retry: writeRetry,
              timeout: writeTimeout,
            });

            return null;
          },
          { concurrency: 1, onError: "fail" },
        );
        const tree = stage({ cwd, base, paths: targetPaths });
        branch(or(eq(hasObserved, false), ne(tree, publication.get("observedTree"))), {
          yes: () => {
            git.commit(
              { flags: { message: publication.get("message") } },
              {
                cwd,
                label: "commit",
                retry: writeRetry,
                timeout: writeTimeout,
              },
            );

            sh(["git", "merge-base", "--is-ancestor", checkout, "HEAD"], {
              cwd,
              label: "verify-push-ancestry",
              retry: writeRetry,
              timeout: writeTimeout,
            });

            return pushUacode(cwd, publication.get("refspec"), publication.get("lease"));
          },
          no: () => null,
        });

        return updatePullRequest({
          cwd,
          base: targetBranch,
          head: branchName,
          title: publication.get("title"),
          body: publication.get("body"),
          url: existingUrl,
        });
      },
      () => removeWorktree(repository, cwd),
    );
  },
);
