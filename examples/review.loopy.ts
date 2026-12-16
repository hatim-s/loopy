import { branch, code, git, log, loopy, lte, size } from "@hatimcodes/loopy";
import { codexExec } from "./codex";

export default loopy("review", {
  description: "Ask Codex to review unstaged changes to tracked files.",
  mode: "full",
  input: { "instructions?": "string" },
  run: ({ input }) => {
    const changes = git.diff({}, { label: "changes" });

    return branch(lte(size(changes), 0), {
      yes: () => {
        log("No unstaged changes to tracked files.");

        return { outcome: "clean", review: null };
      },
      no: () => {
        const diff = git.diff.raw({}, { label: "diff" });

        const prompt = code("review-prompt", {
          in: { diff: diff.get("stdout"), input },
          out: { kind: "value", type: "string" },
          module: "./review-prompt.ts",
        });

        const review = codexExec(
          { args: ["-"], flags: { sandbox: "read-only" } },
          { label: "codex-review", stdin: prompt, timeout: "10m" },
        );

        log("Review completed.");

        return { outcome: "reviewed", review: review.get("stdout") };
      },
    });
  },
});
