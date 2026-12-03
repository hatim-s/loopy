import { branch, code, defineCommand, eq, fail, format, map, type Ref, sh, subgraph } from "loopy";
import { readRetry, readTimeout } from "../options";

type Repo = "www" | "uacode";

const getRef = defineCommand(
  {
    key: "github.remote-sha",
    program: "gh",
    path: ["api"],
    okExitCodes: [0, 1],
    parse: "./nodes/remote-sha.ts",
  },
  { kind: "record", fields: { found: "boolean", sha: "string" } },
);

export const remoteSha = subgraph("remote-ref", (repo: Repo, name: Ref<string>) => {
  const encoded = code("encode-ref", {
    in: { branchName: name },
    out: { kind: "value", type: "string" },
    module: "./nodes/ref-path.ts",
  });

  return getRef(
    {
      args: [
        format("repos/unify-apps/{repo}/git/ref/heads/{encoded}", { repo, encoded }),
        "--jq",
        ".object.sha",
      ],
    },
    { label: "lookup", retry: readRetry, timeout: readTimeout },
  );
});

export const requireRef = subgraph("require-ref", (repo: Repo, name: Ref<string>) => {
  const result = remoteSha(repo, name);

  return branch(eq(result.get("found"), true), {
    yes: () => result.get("sha"),
    no: () =>
      fail(
        format("Missing {repo} branch {name}. Choose an existing source or target branch.", {
          repo,
          name,
        }),
      ),
  });
});

export const readSnapshot = subgraph(
  "snapshot",
  (repo: Repo, sha: Ref<string>, paths: Ref<string[]>) =>
    map(
      paths,
      (path) => {
        const file = sh(
          [
            "gh",
            "api",
            "-H",
            "Accept: application/vnd.github.raw+json",
            format("repos/unify-apps/{repo}/contents/{path}?ref={sha}", { repo, path, sha }),
          ],
          { label: "read-file", retry: readRetry, timeout: readTimeout },
        );

        return { path, contents: file.get("stdout") };
      },
      { concurrency: 1, onError: "fail" },
    ),
);
