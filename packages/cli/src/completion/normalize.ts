import type { CompletionShell } from "./scripts";

export type ValueWord = {
  readonly name: string;
  readonly prefix: string;
  // The shell may replace the whole flag, just "=" and the value, or the value alone.
  readonly wordPrefix: string;
};

function isFlagWithoutEquals(token: string): boolean {
  return token.startsWith("--") && token.length > 2 && !token.includes("=");
}

function collapseSplitEquals(tokens: readonly string[]): string[] {
  const result: string[] = [];

  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index] ?? "";

    if (isFlagWithoutEquals(token) && tokens[index + 1] === "=" && index + 2 < tokens.length) {
      result.push(`${token}=${tokens[index + 2] ?? ""}`);
      index += 2;
      continue;
    }

    result.push(token);
  }

  return result;
}

// COMP_WORDS preserves the spelling of quoted and escaped words. Strip shell quoting without expansion.
function dequoteBashWord(word: string): string {
  return word.replaceAll(
    /'([^']*)(?:'|$)|"((?:\\[\s\S]|[^"\\])*)(?:"|$)|\\([\s\S])/g,
    (raw, single: string | undefined, double: string | undefined, escaped: string | undefined) =>
      single ??
      double?.replaceAll(/\\\n/g, "").replaceAll(/\\([$\x60"\\])/g, "$1") ??
      (escaped === "\n" ? "" : (escaped ?? raw)),
  );
}

/**
 * Splits words around the active cursor and recombines `--flag = value` sequences produced
 * when bash keeps `=` in COMP_WORDBREAKS.
 */
export function normalizeLine(shell: CompletionShell, words: readonly string[], cword: number) {
  if (cword <= 0) {
    return undefined;
  }

  const bash = shell === "bash";
  const args = bash ? words.slice(1).map(dequoteBashWord) : words.slice(1);
  const cursor = cword - 1;
  const current = args[cursor] ?? "";
  const before = bash ? collapseSplitEquals(args.slice(0, cursor)) : args.slice(0, cursor);
  const after = bash ? collapseSplitEquals(args.slice(cursor + 1)) : args.slice(cursor + 1);
  const previous = before.at(-1) ?? "";
  const flag = before.at(-2) ?? "";
  const equals = current.indexOf("=");
  let inline: ValueWord | undefined;

  if (bash && previous === "=" && isFlagWithoutEquals(flag)) {
    before.splice(-2);
    inline = { name: flag.slice(2), prefix: current, wordPrefix: "" };
  } else if (bash && current === "=" && isFlagWithoutEquals(previous)) {
    before.pop();
    inline = { name: previous.slice(2), prefix: "", wordPrefix: "=" };
  } else if (equals > 2 && current.startsWith("--")) {
    inline = {
      name: current.slice(2, equals),
      prefix: current.slice(equals + 1),
      wordPrefix: current.slice(0, equals + 1),
    };
  }

  return { before, current, after, inline };
}
