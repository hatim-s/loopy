import { branch, code, eq, loopy, repeatUntil } from "@hatimcodes/loopy";

export default loopy("catalog-agent", {
  description: "Answer a question using a local model and a read-only catalog.",
  mode: "full",
  input: { question: "string", model: "string", port: "number" },
  run: ({ input }) =>
    repeatUntil(input.get("question"), {
      maxTurns: 4,
      step: (context) => {
        const decision = code("decide", {
          in: { input, context },
          out: { kind: "record", fields: { action: "string", text: "string" } },
          module: "./decide.ts",
          retry: { attempts: 1 },
          timeout: "2m",
        });

        const done = eq(decision.get("action"), "answer");

        const value = branch(done, {
          yes: () => decision.get("text"),
          no: () =>
            code("lookup", {
              in: { context, key: decision.get("text") },
              out: { kind: "value", type: "string" },
              module: "./lookup.ts",
            }),
        });

        return { value, done };
      },
    }),
});
