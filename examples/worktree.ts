import { branch, code, eq, fail, git, type Ref, sh, subgraph } from "loopy";
import { readRetry, readTimeout, writeRetry, writeTimeout } from "./options";

const registered = subgraph("registered-worktree", (repository: Ref<string>, path: Ref<string>) => {
  const worktrees = git.worktree.list(
    {},
    { cwd: repository, label: "list-worktrees", retry: readRetry, timeout: readTimeout },
  );

  return code("match-worktree", {
    in: { worktrees, path },
    out: { kind: "value", type: "boolean" },
    module: "./registered-worktree.ts",
  });
});

export const reserveWorktree = subgraph(
  "reserve-worktree",
  (repository: Ref<string>, path: Ref<string>) => {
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
    const occupied = registered(repository, cwd);

    branch(eq(occupied, true), {
      yes: () =>
        fail(
          "The generated path is already registered as a Git worktree. Inspect it before retrying.",
        ),
      no: () => null,
    });
    sh(["mkdir", "--", cwd], {
      cwd: repository,
      label: "reserve-worktree-path",
      retry: writeRetry,
      timeout: writeTimeout,
    });

    return cwd;
  },
);

export const removeWorktree = subgraph(
  "remove-owned-worktree",
  (repository: Ref<string>, cwd: Ref<string>) => {
    const created = registered(repository, cwd);

    return branch(eq(created, true), {
      yes: () =>
        git.worktree.remove(
          { args: [cwd], flags: { force: true } },
          { cwd: repository, label: "remove-worktree", retry: writeRetry, timeout: writeTimeout },
        ),
      no: () =>
        sh(["sh", "-c", 'if [ -d "$1" ]; then rmdir -- "$1"; fi', "remove-reservation", cwd], {
          cwd: repository,
          label: "remove-reservation",
          retry: writeRetry,
          timeout: writeTimeout,
        }),
    });
  },
);
