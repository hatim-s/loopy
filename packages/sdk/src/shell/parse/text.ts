import type { Json, ParserInput } from "@loopy/core";
import { count, jsonValue, lines, unexpected } from "./shared";

type Wc = { lines: number; words: number; bytes: number; file?: string };

type UniqCount = { count: number; line: string };

type GrepMatch = { file: string | null; line: number; text: string };

type Grep = { matches: GrepMatch[]; binaryMatches: string[] };

type Sha256 = { hash: string; file: string };

export function parseWc({ stdout }: ParserInput): Wc[] {
  const rows = lines(stdout);

  // wc prints a total row exactly when it reads more than one operand.
  if (rows.length > 1) {
    rows.pop();
  }

  return rows.map((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)(?:[ \t]+(.*))?$/.exec(line);

    if (!match) {
      unexpected("wc", line);
    }

    const entry = {
      lines: count(match[1], "wc", line),
      words: count(match[2], "wc", line),
      bytes: count(match[3], "wc", line),
    };

    return match[4] === undefined ? entry : { ...entry, file: match[4] };
  });
}

export function parseUniqCount({ stdout }: ParserInput): UniqCount[] {
  return lines(stdout).map((line) => {
    const match = /^\s*(\d+) ([\s\S]*)$/.exec(line);

    if (!match) {
      unexpected("uniq", line);
    }

    return { count: count(match[1], "uniq", line, 1), line: match[2] ?? "" };
  });
}

function parseGrepMatch(line: string): GrepMatch {
  const single = /^(\d+):([\s\S]*)$/.exec(line);

  if (single) {
    return { file: null, line: count(single[1], "grep", line, 1), text: single[2] ?? "" };
  }

  const match = /^(.*?):(\d+):([\s\S]*)$/.exec(line);

  if (!match) {
    unexpected("grep", line);
  }

  return { file: match[1] ?? null, line: count(match[2], "grep", line, 1), text: match[3] ?? "" };
}

export function parseGrep({ stdout, exitCode }: ParserInput): Grep {
  const result: Grep = { matches: [], binaryMatches: [] };

  if (exitCode === 1) {
    return result;
  }

  for (const line of lines(stdout)) {
    const binary = /^Binary file (.+) matches$/.exec(line);

    if (binary?.[1]) {
      result.binaryMatches.push(binary[1]);
      continue;
    }

    result.matches.push(parseGrepMatch(line));
  }

  return result;
}

export function parseGrepCount({ stdout }: ParserInput): number {
  const value = stdout.trim();

  if (!/^\d+$/.test(value)) {
    unexpected("grep", stdout);
  }

  return count(value, "grep", stdout);
}

function checksumPath(path: string, line: string): string {
  let decoded = "";
  let start = 0;

  for (let index = path.indexOf("\\"); index !== -1; index = path.indexOf("\\", start)) {
    const escape = path[index + 1];

    if (escape !== "n" && escape !== "r" && escape !== "\\") {
      unexpected("sha256sum", line);
    }

    decoded += path.slice(start, index);
    decoded += escape === "n" ? "\n" : escape === "r" ? "\r" : "\\";
    start = index + 2;
  }

  return decoded + path.slice(start);
}

export function parseSha256({ stdout }: ParserInput): Sha256[] {
  return lines(stdout).map((line) => {
    const match = /^(\\?)([a-fA-F0-9]{64}) [ *](.+)$/.exec(line);

    if (!match?.[2] || !match[3]) {
      unexpected("sha256sum", line);
    }

    const file = match[1] ? checksumPath(match[3], line) : match[3];

    return { hash: match[2].toLowerCase(), file };
  });
}

export function parseJq({ stdout }: ParserInput): Json {
  const values = lines(stdout).map((line) => jsonValue(line, "jq"));

  return values.length === 1 ? (values[0] ?? null) : values;
}
