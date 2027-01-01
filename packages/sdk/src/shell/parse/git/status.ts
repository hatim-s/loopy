import type { ParserInput } from "@loopy/core";
import { nulFields, required, unexpected } from "../shared";
import { SHA } from "./shared";

type Change = {
  path: string;
  status: "added" | "modified" | "deleted" | "renamed" | "copied" | "typechange";
  from?: string;
};

type Conflict = { path: string; status: string };

type Status = {
  branch: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  staged: Change[];
  unstaged: Change[];
  untracked: string[];
  conflicts: Conflict[];
  stashes: number;
};

const CHANGE_STATUSES = new Map<string, Change["status"]>([
  ["A", "added"],
  ["M", "modified"],
  ["D", "deleted"],
  ["R", "renamed"],
  ["C", "copied"],
  ["T", "typechange"],
]);

function addChange(target: Change[], code: string, path: string, from?: string) {
  if (code === ".") {
    return;
  }

  const status = CHANGE_STATUSES.get(code) ?? unexpected("git status", `${code} ${path}`);
  target.push(from && (code === "R" || code === "C") ? { path, status, from } : { path, status });
}

function statusHeader(result: Status, line: string) {
  const stash = /^# stash (\d+)$/.exec(line);

  if (stash) {
    result.stashes = Number(stash[1]);

    return;
  }

  if (line.startsWith("# branch.oid ")) {
    const oid = line.slice(13);

    if (oid !== "(initial)" && !SHA.test(oid)) {
      unexpected("git status", line);
    }

    return;
  }

  if (line.startsWith("# branch.head ")) {
    const branch = required(line.slice(14), "git status", line);
    result.branch = branch === "(detached)" ? null : branch;

    return;
  }

  if (line.startsWith("# branch.upstream ")) {
    result.upstream = required(line.slice(18), "git status", line);

    return;
  }

  const ab = /^# branch.ab \+(\d+) -(\d+)$/.exec(line);

  if (!ab) {
    unexpected("git status", line);
  }

  result.ahead = Number(ab[1]);
  result.behind = Number(ab[2]);
}

const MODE = /^[0-7]{6}$/;

// Literal porcelain layouts let the bundler discard these patterns in other command parsers.
const ORDINARY = [MODE, MODE, MODE, SHA, SHA];

const RENAMED = [MODE, MODE, MODE, SHA, SHA, /^[RC]\d+$/];

const UNMERGED = [MODE, MODE, MODE, MODE, SHA, SHA, SHA];

function statusRecord(result: Status, line: string, from?: string) {
  const match = /^([12u]) ([.AMDRCTU]{2}) (?:N\.\.\.|S[.C][.M][.U]) /.exec(line);

  if (!match || (match[1] === "2" && !from)) {
    unexpected("git status", line);
  }

  const fields = match[1] === "u" ? UNMERGED : match[1] === "2" ? RENAMED : ORDINARY;
  let offset = match[0].length;

  // The rest of the line is a literal path, including any leading or repeated spaces.
  for (const pattern of fields) {
    const end = line.indexOf(" ", offset);

    if (end < 0 || !pattern.test(line.slice(offset, end))) {
      unexpected("git status", line);
    }

    offset = end + 1;
  }

  const path = required(line.slice(offset), "git status", line);
  const xy = required(match[2], "git status", line);

  if (match[1] === "u") {
    result.conflicts.push({ path, status: xy });

    return;
  }

  addChange(result.staged, xy.charAt(0), path, from);
  addChange(result.unstaged, xy.charAt(1), path, from);
}

export function parseStatus({ stdout }: ParserInput): Status {
  const result: Status = {
    branch: null,
    upstream: null,
    ahead: 0,
    behind: 0,
    staged: [],
    unstaged: [],
    untracked: [],
    conflicts: [],
    stashes: 0,
  };

  const fields = nulFields(stdout, "git status");

  for (let index = 0; index < fields.length; index++) {
    const line = required(fields[index], "git status", stdout);

    if (line.startsWith("# ")) {
      statusHeader(result, line);
    } else if (line.startsWith("? ")) {
      result.untracked.push(required(line.slice(2), "git status", line));
    } else if (line.startsWith("! ")) {
      required(line.slice(2), "git status", line);
    } else {
      const from = line.startsWith("2 ")
        ? required(fields[++index], "git status", line)
        : undefined;

      statusRecord(result, line, from);
    }
  }

  return result;
}
