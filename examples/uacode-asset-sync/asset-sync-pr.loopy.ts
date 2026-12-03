import { branch, code, eq, loopy, now, uuid } from "loopy";
import { apply } from "./apply";
import { selectBase } from "./base";
import { preview } from "./preview";

export default loopy("uacode-asset-sync", {
  description: "Sync requested uacode assets in a disposable worktree and open a focused PR.",
  mode: "full",
  input: {
    repository: "string",
    assets: "json[]",
    "exportDirectory?": "string",
    "feature?": "string",
    "indexPath?": "string",
    "dryRun?": "boolean",
    "base?": "string",
    "branchPrefix?": "string",
    "prTitle?": "string",
  },
  inputValidation: { minItems: { assets: 1 }, unknownKeys: "reject" },
  run: ({ input }) => {
    const request = code("validate-request", {
      in: { input },
      out: {
        kind: "record",
        fields: {
          repository: "string",
          assets: "json[]",
          exportDirectory: "string",
          feature: "string",
          indexPath: "string",
          dryRun: "boolean",
          base: "string",
          branchPrefix: "string",
          prTitle: "string",
        },
      },
      module: "./nodes/validate.ts",
    });

    const cwd = request.get("repository");
    const baseRef = request.get("base");
    const dryRun = request.get("dryRun");

    const base = selectBase(
      cwd,
      baseRef,
      request.get("branchPrefix"),
      dryRun,
      request.get("exportDirectory"),
    );

    const prompt = code("sync-prompt", {
      in: { request, base },
      out: { kind: "value", type: "string" },
      module: "./nodes/sync-prompt.ts",
    });

    return branch(eq(dryRun, true), {
      yes: () => preview(request, cwd, base, prompt),
      no: () => {
        const target = code("worktree-target", {
          in: { request, id: uuid(), time: now() },
          out: { kind: "record", fields: { branch: "string", worktree: "string" } },
          module: "./nodes/target.ts",
        });

        return apply(
          request,
          cwd,
          base,
          baseRef,
          request.get("prTitle"),
          target.get("branch"),
          target.get("worktree"),
          prompt,
        );
      },
    });
  },
});
