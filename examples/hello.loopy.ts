import { code, log, loopy } from "@hatimcodes/loopy";

export default loopy("hello", {
  description: "Greet someone and record the result as a durable node.",
  input: { name: "string", "enthusiastic?": "boolean" },
  run: ({ input }) => {
    const greeting = code("greet", {
      in: { input },
      out: { kind: "value", type: "string" },
      module: "./greet.ts",
    });

    log(greeting);

    return { greeting };
  },
});
