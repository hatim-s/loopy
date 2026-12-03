import { branch, code, eq, fail, git, type Ref, sh, subgraph } from "loopy";
import { readRetry, readTimeout, writeRetry, writeTimeout } from "./options";

const registration = subgraph(
  "registered-worktree",
  (repository: Ref<string>, path: Ref<string>, owner: Ref<string>) => {
    const worktrees = git.worktree.list(
      {},
      { cwd: repository, label: "list-worktrees", retry: readRetry, timeout: readTimeout },
    );

    return code("match-worktree", {
      in: { worktrees, path, owner },
      out: { kind: "value", type: "string" },
      module: "./registered-worktree.ts",
    });
  },
);

export const reserveWorktree = subgraph(
  "reserve-worktree",
  (repository: Ref<string>, path: Ref<string>, owner: Ref<string>) => {
    const destination = sh(
      [
        "sh",
        "-c",
        'set -eu; parent=$(dirname -- "$1"); cd -- "$parent"; printf "%s/%s" "$(pwd -P)" "$(basename -- "$1")"',
        "worktree-path",
        path,
      ],
      { cwd: repository, label: "resolve-worktree-path", retry: readRetry, timeout: readTimeout },
    );

    const cwd = destination.get("stdout");
    const state = registration(repository, cwd, owner);

    branch(eq(state, "absent"), {
      yes: () => null,
      no: () =>
        fail(
          "The generated path is already registered as a Git worktree. Inspect it before retrying.",
        ),
    });
    sh(["mkdir", "-m", "700", "--", cwd], {
      cwd: repository,
      label: "reserve-worktree-path",
      retry: writeRetry,
      timeout: writeTimeout,
    });

    return cwd;
  },
);

export const createWorktree = subgraph(
  "create-worktree",
  (repository: Ref<string>, cwd: Ref<string>, checkout: Ref<string>, owner: Ref<string>) =>
    sh(["git", "worktree", "add", "--detach", "--lock", "--reason", owner, cwd, checkout], {
      cwd: repository,
      label: "add",
      retry: writeRetry,
      timeout: writeTimeout,
    }),
);

export const removeWorktree = subgraph(
  "remove-owned-worktree",
  (repository: Ref<string>, cwd: Ref<string>, owner: Ref<string>) => {
    const state = registration(repository, cwd, owner);

    return branch(eq(state, "owned"), {
      yes: () =>
        sh(["git", "worktree", "remove", "--force", "--force", cwd], {
          cwd: repository,
          label: "remove-worktree",
          retry: writeRetry,
          timeout: writeTimeout,
        }),
      no: () =>
        branch(eq(state, "absent"), {
          yes: () =>
            sh(["sh", "-c", 'if [ -d "$1" ]; then rmdir -- "$1"; fi', "remove-reservation", cwd], {
              cwd: repository,
              label: "remove-reservation",
              retry: writeRetry,
              timeout: writeTimeout,
            }),
          no: () => null,
        }),
    });
  },
);
