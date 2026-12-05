import { Effect } from "effect";
import { type Command, defineCommand, parseSafeInteger } from "../command";
import { analyzeCompletion } from "../completion/analyze";
import { executeCompletionQuery } from "../completion/resolve";
import {
  COMPLETION_SHELLS,
  completionScript,
  formatCandidates,
  isCompletionShell,
} from "../completion/scripts";
import { CliError } from "../errors";
import { printLine } from "../output";

const SHELL_LIST = COMPLETION_SHELLS.join(" or ");

const SHELL_COMMANDS = COMPLETION_SHELLS.map((shell) => `loopy completion ${shell}`).join(" or ");

export const completion = defineCommand({
  path: ["completion"],
  summary: `Print a ${SHELL_LIST} shell completion script`,
  options: {},
  positionals: [{ name: "shell", label: `Shell (${SHELL_LIST})`, kind: "shell" }],
  run: (cli) =>
    Effect.gen(function* () {
      const [shell] = cli.args;

      if (!isCompletionShell(shell)) {
        return yield* new CliError({
          message: `Unsupported shell '${shell}'. Use ${SHELL_COMMANDS}.`,
        });
      }

      printLine(completionScript(shell));
    }),
});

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
        const cword = parseSafeInteger(rawCword);

        if (!isCompletionShell(shell) || cword === undefined || cword < 0) {
          return;
        }

        const query = analyzeCompletion(getCommands(), shell, cword, words);
        const candidates = yield* executeCompletionQuery(cli, query);
        const output = formatCandidates(shell, candidates);

        if (output) {
          printLine(output);
        }
      }),
  });
}
