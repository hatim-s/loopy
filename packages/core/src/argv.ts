function checkOperator(line: string, index: number) {
  const char = line.charAt(index);

  if ("|><;&`".includes(char) || line.startsWith("$(", index)) {
    throw new Error(
      `Unsupported shell character '${char === "$" ? "$(" : char}'. Pass stdin or use separate commands instead.`,
    );
  }
}

function escapes(quote: string, next: string): boolean {
  if (!quote && !next) {
    throw new Error(
      "Trailing backslash in command. Add an escaped character or remove the backslash.",
    );
  }

  return !quote || (quote === '"' && (next === '"' || next === "\\"));
}

export function parseArgv(line: string): string[] {
  const words: string[] = [];
  let word: string | undefined;
  let quote = "";

  for (let index = 0; index < line.length; index++) {
    const char = line.charAt(index);

    if (!quote && /\s/u.test(char)) {
      if (word !== undefined) {
        words.push(word);
        word = undefined;
      }

      continue;
    }

    // Opening a quote starts a word even when the quoted argument is empty.
    word ??= "";

    if (char === quote) {
      quote = "";
    } else if (!quote && (char === "'" || char === '"')) {
      quote = char;
    } else if (char === "\\" && escapes(quote, line.charAt(index + 1))) {
      word += line.charAt(++index);
    } else {
      if (!quote) {
        checkOperator(line, index);
      }

      word += char;
    }
  }

  if (quote) {
    throw new Error(`Unterminated ${quote} quote. Close the quote before running the command.`);
  }

  if (word !== undefined) {
    words.push(word);
  }

  return words;
}
