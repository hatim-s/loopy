import { Schema } from "effect";

const reply = Schema.decodeUnknownSync(
  Schema.Struct({
    choices: Schema.Array(Schema.Struct({ message: Schema.Struct({ content: Schema.String }) })),
  }),
);

const decision = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      action: Schema.Literals(["lookup", "answer"]),
      text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
    }),
  ),
);

const instructions = `Use the catalog to answer the question. Only use prices in the supplied context.
Return one JSON object. To get a missing price, return {"action":"lookup","text":"pencil"}
with one of pencil, notebook or eraser. When ready, return {"action":"answer","text":"your answer"}.`;

export default async function decide({
  input,
  context,
}: {
  input: { model: string; port: number };
  context: string;
}) {
  if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535) {
    throw new Error("Supply the port of a local chat completions server.");
  }

  const response = await fetch(`http://127.0.0.1:${input.port}/v1/chat/completions`, {
    method: "POST",
    redirect: "error",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: input.model,
      messages: [
        { role: "system", content: instructions },
        { role: "user", content: context },
      ],
      response_format: { type: "json_object" },
    }),
  });

  if (!response.ok) {
    throw new Error(
      `Local model returned HTTP ${response.status}. Check the server and model name.`,
    );
  }

  return decision(reply(await response.json()).choices[0]?.message.content);
}
