import type { PositionalDefinition } from "@loopy/sdk";

export const USAGE_LINE = /^Usage:\s*\S/i;

const SECTION_HEADING = /^(?:[A-Za-z][\w /-]*:|[A-Z][A-Z /-]*)\s*$/;

const POSITIONAL_NAME = /^[A-Za-z][A-Za-z0-9_-]*$/;

export function section(lines: string[], title: string): string[] {
  const heading = title.toLowerCase();
  const start = lines.findIndex((line) => line.trim().replace(/:$/, "").toLowerCase() === heading);

  if (start < 0) {
    return [];
  }

  const end = lines.findIndex((line, index) => index > start && SECTION_HEADING.test(line));

  return lines.slice(start + 1, end < 0 ? undefined : end);
}

/** `<name>`, `[name]` or `name...` to a definition, or undefined for noise like OPTIONS. */
export function parsePositionalToken(token: string): PositionalDefinition | undefined {
  const variadic = token.includes("...");
  const optional = token.startsWith("[");

  const rawName =
    token
      .replace(/[<>[\]]/g, "")
      .replace(/\.\.\.$/, "")
      .split(/\s+/)
      .at(-1) ?? "";

  if (!POSITIONAL_NAME.test(rawName) || ["OPTIONS", "FLAGS"].includes(rawName.toUpperCase())) {
    return undefined;
  }

  return { name: rawName.toLowerCase(), optional, ...(variadic && { variadic: true }) };
}

export function usageLines(lines: string[]): string[] {
  const usage = lines.find((line) => USAGE_LINE.test(line));

  if (usage) {
    return [usage.replace(/^Usage:\s*/i, "")];
  }

  const usageSection = section(lines, "Usage");

  return usageSection.length ? usageSection : section(lines, "Synopsis");
}

export function usageTokens(line: string): string[] {
  const tokens: string[] = [];
  let previous = 0;
  let depth = 0;

  for (const match of line.matchAll(/\[?<[^>]+>(?:\.\.\.)?\]?|\[[A-Za-z][\w-]*(?:\.\.\.)?\]/g)) {
    // Include the last token's brackets once, even when it was a flag value.
    const prefix = line.slice(previous, match.index);
    previous = match.index;
    depth += (prefix.match(/\[/g)?.length ?? 0) - (prefix.match(/\]/g)?.length ?? 0);

    if (/(?:^|[\s[])-{1,2}[\w-]+[ =]*$/.test(prefix)) {
      continue;
    }

    tokens.push(depth > 0 && !match[0].startsWith("[") ? `[${match[0]}]` : match[0]);
  }

  return tokens;
}

export function parsePositionals(lines: string[], usage: string[]): PositionalDefinition[] {
  const args = section(lines, "Arguments");
  const result = new Map<string, PositionalDefinition>();

  for (const line of args.length ? args : usage) {
    const tokens = args.length ? [line.trim().split(/\s{2,}/, 1)[0] ?? ""] : usageTokens(line);

    for (const token of tokens) {
      const positional = parsePositionalToken(token);

      if (positional && !result.has(positional.name)) {
        result.set(positional.name, positional);
      }
    }

    if (!args.length && result.size) {
      break;
    }
  }

  return [...result.values()];
}
