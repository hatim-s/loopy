import { code, type Ref, sh, subgraph } from "loopy";
import { writeRetry, writeTimeout } from "./options";

export const createUacodePr = subgraph(
  "create-uacode-pr",
  ({
    cwd,
    base,
    head,
    title,
    body,
  }: {
    cwd: Ref<string>;
    base: Ref<string>;
    head: Ref<string>;
    title: Ref<string>;
    body: Ref<string>;
  }) => {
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

    return code("check-pr-url", {
      in: { stdout: created.get("stdout") },
      out: { kind: "value", type: "string" },
      module: "./check-uacode-pr-url.ts",
    });
  },
);
