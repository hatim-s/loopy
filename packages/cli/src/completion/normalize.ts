import type { InlineStyle } from "./candidates";
import type { CompletionShell } from "./scripts";

export type InlineEquals = {
  readonly option: string;
  readonly style: Exclude<InlineStyle, "plain">;
  readonly valuePrefix: string;
};

export type NormalizedLine = {
  readonly before: readonly string[];
  readonly current: string;
  readonly after: readonly string[];
  readonly inlineEquals: InlineEquals | undefined;
};

function isFlagWithoutEquals(token: string): boolean {
  return token.startsWith("--") && token.length > 2 && !token.includes("=");
}

function collapseSplitEquals(shell: CompletionShell, tokens: readonly string[]): string[] {
  if (shell !== "bash") {
    return [...tokens];
  }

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

  const args = words.slice(1).map((word) => (shell === "bash" ? dequoteBashWord(word) : word));
  const cursor = cword - 1;
  const before: string[] = [];
  let inlineEquals: InlineEquals | undefined;

  for (let index = 0; index < cursor; index++) {
    const token = args[index] ?? "";

    if (
      shell === "bash" &&
      isFlagWithoutEquals(token) &&
      index + 1 < cursor &&
      args[index + 1] === "="
    ) {
      if (index + 2 < cursor) {
        before.push(`${token}=${args[index + 2] ?? ""}`);
        index += 2;
        continue;
      }

      inlineEquals = { option: token, style: "after-equals", valuePrefix: args[cursor] ?? "" };
      break;
    }

    before.push(token);
  }

  const rawCurrent = args[cursor] ?? "";

  if (!inlineEquals && shell === "bash" && rawCurrent === "=") {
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

  const after = collapseSplitEquals(shell, args.slice(cursor + 1));

  return { before, current: rawCurrent, after, inlineEquals };
}
