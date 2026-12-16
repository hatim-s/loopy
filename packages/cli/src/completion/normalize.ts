import type { CompletionShell } from "./scripts";

export type InlineStyle = "plain" | "full" | "after-equals" | "on-equals";

type InlineEquals = {
  readonly option: string;
  readonly style: Exclude<InlineStyle, "plain">;
  readonly valuePrefix: string;
};

type NormalizedLine = {
  readonly before: readonly string[];
  readonly current: string;
  readonly after: readonly string[];
  readonly inlineEquals: InlineEquals | undefined;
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
export function normalizeLine(
  shell: CompletionShell,
  words: readonly string[],
  cword: number,
): NormalizedLine | undefined {
  if (cword <= 0) {
    return undefined;
  }

  const bash = shell === "bash";
  const args = bash ? words.slice(1).map(dequoteBashWord) : words.slice(1);
  const cursor = cword - 1;
  const rawCurrent = args[cursor] ?? "";
  const before = bash ? collapseSplitEquals(args.slice(0, cursor)) : args.slice(0, cursor);
  const after = bash ? collapseSplitEquals(args.slice(cursor + 1)) : args.slice(cursor + 1);
  let inlineEquals: InlineEquals | undefined;

  if (bash && before.at(-1) === "=" && isFlagWithoutEquals(before.at(-2) ?? "")) {
    before.pop();
    const option = before.pop();

    if (option) {
      inlineEquals = { option, style: "after-equals", valuePrefix: rawCurrent };
    }
  }

  if (!inlineEquals && bash && rawCurrent === "=") {
    const previous = before.at(-1);

    if (previous && isFlagWithoutEquals(previous)) {
      before.pop();
      inlineEquals = { option: previous, style: "on-equals", valuePrefix: "" };
    }
  }

  if (!inlineEquals && rawCurrent.startsWith("--") && rawCurrent.includes("=")) {
    const equals = rawCurrent.indexOf("=");
    const option = rawCurrent.slice(0, equals);

    if (option.length > 2) {
      inlineEquals = { option, style: "full", valuePrefix: rawCurrent.slice(equals + 1) };
    }
  }

  return { before, current: rawCurrent, after, inlineEquals };
}
