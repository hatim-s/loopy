import type { ParserInput } from "@loopy/core";
import { isRecord } from "@loopy/core/validation";
import { count, jsonValue, lines, nulFields, required, unexpected } from "./shared";

type Stat = {
  path: string;
  size: number;
  mtime: string;
  type: "file" | "directory" | "symlink" | "other";
  mode: string;
};

type Du = { path: string; kilobytes: number };

type Df = {
  filesystem: string;
  kilobytes: number;
  used: number;
  available: number;
  capacity: number;
  mountedOn: string;
};

type TreeNode = { type: "directory" | "file"; name: string; contents?: TreeNode[] };

// Neither BSD -f nor GNU -c interprets git's %x00. SOH separates metadata fields.
export const STAT_DARWIN_FORMAT = "%N\x01%z\x01%m\x01%HT\x01%Lp";

export const STAT_LINUX_FORMAT = "%n\x01%s\x01%Y\x01%F\x01%a";

export function parseFind({ stdout }: ParserInput): string[] {
  return nulFields(stdout, "find").map((path) => required(path, "find", stdout));
}

export function parseLs({ stdout }: ParserInput): string[] {
  return nulFields(stdout, "ls").map((path) => {
    const entry = required(path, "ls", stdout).replace(/\/$/, "");

    return entry.slice(entry.lastIndexOf("/") + 1);
  });
}

function statType(value: string): Stat["type"] {
  switch (value.toLowerCase()) {
    case "regular file":
    case "regular empty file":
      return "file";
    case "directory":
      return "directory";
    case "symbolic link":
      return "symlink";
    default:
      return "other";
  }
}

export function parseStat({ stdout }: ParserInput): Stat[] {
  const entries: Stat[] = [];
  let cursor = 0;
  // Sticky matching keeps an incomplete record from being retried at every character.
  const records = /([\s\S]*?)\x01(\d+)\x01(-?\d+)\x01([^\x01\n]+)\x01([0-7]{1,4})\n/gy;

  for (const match of stdout.matchAll(records)) {
    const [line, path = "", size = "", seconds = "", type = "", mode = ""] = match;
    const date = new Date(Number(seconds) * 1000);

    if (!path || !Number.isFinite(date.getTime())) {
      unexpected("stat", line);
    }

    entries.push({
      path,
      size: count(size, "stat", line),
      mtime: date.toISOString(),
      type: statType(type),
      mode,
    });
    cursor += line.length;
  }

  if (cursor !== stdout.length) {
    unexpected("stat", stdout.slice(cursor));
  }

  return entries;
}

export function parseDu({ stdout }: ParserInput): Du[] {
  return lines(stdout).map((line) => {
    const match = /^(\d+)\t(.+)$/.exec(line);

    if (!match?.[2]) {
      unexpected("du", line);
    }

    return { path: match[2], kilobytes: count(match[1], "du", line) };
  });
}

export function parseDf({ stdout }: ParserInput): Df[] {
  const [header = "", ...rows] = lines(stdout);

  if (
    !/^Filesystem\s+(?:1024-blocks|1K-blocks)\s+Used\s+Available\s+(?:Capacity|Use%)\s+Mounted on$/.test(
      header,
    )
  ) {
    unexpected("df", header);
  }

  return rows.map((line) => {
    const match = /^(.*?)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)%\s+(.+)$/.exec(line);

    if (!match?.[1] || !match[6]) {
      unexpected("df", line);
    }

    return {
      filesystem: match[1],
      kilobytes: count(match[2], "df", line),
      used: count(match[3], "df", line),
      available: count(match[4], "df", line),
      capacity: count(match[5], "df", line),
      mountedOn: match[6],
    };
  });
}

function trimmed(stdout: string, command: string): string {
  return stdout.trim() || unexpected(command, stdout);
}

export function parseRealpath({ stdout }: ParserInput): string {
  return trimmed(stdout, "realpath");
}

export function parseWhich({ stdout, exitCode }: ParserInput): string | null {
  return exitCode === 1 ? null : trimmed(stdout, "which");
}

export function parseMktemp({ stdout }: ParserInput): string {
  return trimmed(stdout, "mktemp");
}

// BOUNDARY: tree JSON is untrusted command output; validate each recursive node here.
function treeNode(value: ReturnType<typeof jsonValue>, line: string): TreeNode {
  if (
    !isRecord(value) ||
    (value.type !== "file" && value.type !== "directory" && value.type !== "link") ||
    typeof value.name !== "string"
  ) {
    unexpected("tree", line);
  }

  const node: TreeNode = {
    type: value.type === "directory" ? "directory" : "file",
    name: value.name,
  };

  if (value.contents !== undefined) {
    if (!Array.isArray(value.contents) || value.type !== "directory") {
      unexpected("tree", line);
    }

    node.contents = value.contents.map((child) => treeNode(child, line));
  }

  return node;
}

export function parseTree({ stdout }: ParserInput): TreeNode[] {
  const value = jsonValue(stdout, "tree");

  if (!Array.isArray(value)) {
    unexpected("tree", stdout);
  }

  return value.map((node) => treeNode(node, stdout));
}
