import { code, type Ref, sh, subgraph } from "loopy";
import { readRetry, readTimeout } from "./options";

export const requireUacodeOrigin = subgraph("uacode-origin", (cwd: Ref<string>) => {
  const origin = sh(["git", "remote", "get-url", "origin"], {
    cwd,
    label: "read-origin",
    retry: readRetry,
    timeout: readTimeout,
  });

  return code("check-origin", {
    in: { origin: origin.get("stdout") },
    out: { kind: "value", type: "json" },
    module: "./check-uacode-origin.ts",
  });
});
