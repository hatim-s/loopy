import { branch, code, eq, fail, format, fs, git, type Ref, rescue, sh, subgraph } from "loopy";
import { readRetry, readTimeout, writeRetry, writeTimeout } from "../options";
import { requireUacodeOrigin } from "../uacode-origin";

export const selectBase = subgraph(
  "prerequisites",
  (
    cwd: Ref<string>,
    baseRef: Ref<string>,
    prefix: Ref<string>,
    dryRun: Ref<boolean>,
    directory: Ref<string>,
  ) => {
    requireUacodeOrigin(cwd);
    sh(["git", "check-ref-format", "--branch", baseRef], {
      cwd,
      label: "check-base-ref",
      retry: readRetry,
      timeout: readTimeout,
    });
    sh(["git", "check-ref-format", "--branch", format("{prefix}-check", { prefix })], {
      cwd,
      label: "check-prefix",
      retry: readRetry,
      timeout: readTimeout,
    });

    const remote = sh(
      ["git", "ls-remote", "--exit-code", "origin", format("refs/heads/{baseRef}", { baseRef })],
      { cwd, label: "remote-base", retry: readRetry, timeout: readTimeout },
    );

    const sha = code("base-sha", {
      in: { stdout: remote.get("stdout") },
      out: { kind: "value", type: "string" },
      module: "./nodes/base-sha.ts",
    });

    const base = branch(eq(dryRun, true), {
      yes: () => {
        const head = git.revParse(
          { args: ["HEAD"] },
          {
            cwd,
            label: "preview-head",
            retry: readRetry,
            timeout: readTimeout,
          },
        );

        return branch(eq(head, sha), {
          yes: () => head,
          no: () =>
            fail(
              "Preview requires HEAD at the selected origin base. Use a checkout at that commit.",
            ),
        });
      },
      no: () => {
        git.fetch(
          { args: ["origin", sha] },
          {
            cwd,
            label: "fetch-base",
            retry: writeRetry,
            timeout: writeTimeout,
          },
        );

        return git.revParse(
          { args: [format("{sha}{peel}", { sha, peel: "^{commit}" })], flags: { verify: true } },
          {
            cwd,
            label: "verify-base",
            retry: readRetry,
            timeout: readTimeout,
          },
        );
      },
    });

    rescue(
      () =>
        sh(
          [
            "git",
            "cat-file",
            "-e",
            format("{base}:scripts/platform-feature-assets/sync-t2w-assets.mjs", { base }),
          ],
          {
            cwd,
            label: "check-sync-script",
            retry: readRetry,
            timeout: readTimeout,
          },
        ),
      () => fail("The selected base lacks the sync script. Merge unify-apps/uacode#40724 first."),
    );
    sh(["gh", "auth", "status"], {
      cwd,
      label: "check-gh-auth",
      retry: readRetry,
      timeout: readTimeout,
    });
    branch(eq(directory, ""), {
      yes: () =>
        rescue(
          () =>
            sh(["sh", "-c", 'test -n "$UA_ASSET_EXPORT_WEBHOOK_URL"'], {
              cwd,
              label: "check-webhook-env",
              retry: readRetry,
              timeout: readTimeout,
            }),
          () =>
            fail(
              "Missing UA_ASSET_EXPORT_WEBHOOK_URL. Set it in the inherited environment or supply exportDirectory.",
            ),
        ),
      no: () =>
        fs.stat(
          { args: [directory] },
          {
            cwd,
            label: "check-export-directory",
            retry: readRetry,
            timeout: readTimeout,
          },
        ),
    });

    return base;
  },
);
