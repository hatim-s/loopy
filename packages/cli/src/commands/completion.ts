import { Effect } from "effect";
import { type Command, defineCommand } from "../command";
import { resolveCompletion } from "../completion/resolve";
import { completionScript, formatCandidates, isCompletionShell } from "../completion/scripts";
import { CliError } from "../errors";
import { printLine } from "../output";

export const completion = defineCommand({
  path: ["completion"],
  summary: "Print a zsh or bash shell completion script",
  options: {},
  positionals: [{ name: "shell", label: "Shell (zsh or bash)" }],
  run: (cli) =>
    Effect.gen(function* () {
      const [shell] = cli.args;

      if (!isCompletionShell(shell)) {
        return yield* new CliError({
          message: `Unsupported shell '${shell}'. Use loopy completion zsh or loopy completion bash.`,
        });
      }

      printLine(completionScript(shell));
    }),
});

function parseWordIndex(raw: string): number | undefined {
  if (!/^\d+$/.test(raw)) {
    return undefined;
  }

  const parsed = Number(raw);

  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

export function makeCompleteCommand(getCommands: () => readonly Command[]): Command {
  return defineCommand({
    path: ["__complete"],
    summary: "Return shell completion candidates for the current command line",
    options: {},
    positionals: [
      { name: "shell", label: "Shell" },
      { name: "cword", label: "Word index" },
      { name: "words", label: "Command line words", arity: "rest" },
    ],
    hidden: true,
    run: (cli) =>
      Effect.gen(function* () {
        const [shell, rawCword, words] = cli.args;
        const cword = parseWordIndex(rawCword);

        if (!isCompletionShell(shell) || cword === undefined) {
          return;
        }

        const candidates = yield* resolveCompletion(getCommands(), cli, shell, cword, words);
        const output = formatCandidates(shell, candidates);

        if (output) {
          printLine(output);
        }
      }),
  });
}
