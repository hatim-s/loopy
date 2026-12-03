import { branch, code, defineCommand, eq, fail, format, type Ref, sh, subgraph } from "loopy";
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
  (repo: Repo, sha: Ref<string>, paths: Ref<string[]>, scratch: Ref<string>) => {
    const directory = format("{scratch}/{repo}-{sha}", { scratch, repo, sha });

    const result = sh(
      [
        "sh",
        "-c",
        `set -eu
directory="$1"
endpoint="$2"
sha="$3"
shift 3
mkdir -p -- "$directory"
for path do
  file="$directory/$path"
  mkdir -p -- "\${file%/*}"
  gh api -H "Accept: application/vnd.github.raw+json" "$endpoint/$path?ref=$sha" > "$file"
done
cd -- "$directory"
git hash-object --no-filters -- "$@"`,
        "download-snapshot",
        directory,
        format("repos/unify-apps/{repo}/contents", { repo }),
        sha,
        paths,
      ],
      { label: "read-files", retry: readRetry, timeout: readTimeout },
    );

    return { directory, hashes: result.get("stdout") };
  },
);
