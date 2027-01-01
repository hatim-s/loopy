import type { ParserInput } from "@loopy/core";
import { lines, nulFields, required, unexpected } from "../shared";
import { ISO_DATE, SHA } from "./shared";

export const GIT_BRANCH_FORMAT =
  "%(refname:short)%00%(HEAD)%00%(upstream:short)%00%(objectname)%00%(upstream:track)";

export const GIT_STASH_FORMAT = "%gd%x00%H%x00%gs";

export const GIT_TAG_FORMAT = "%(refname:short)%00%(objectname)%00%(taggerdate:iso-strict)";

type Branch = {
  name: string;
  current: boolean;
  upstream: string | null;
  sha: string;
  ahead: number;
  behind: number;
};

type Stash = { ref: string; sha: string; message: string };

type Tag = { name: string; sha: string; date: string | null };

type Remote = { name: string; fetch: string | null; push: string | null };

function columns(line: string, count: number, command: string) {
  const fields = line.split("\0");

  if (fields.length !== count) {
    unexpected(command, line);
  }

  return fields;
}

function tracking(value: string, line: string) {
  if (!value || value === "[gone]") {
    return { ahead: 0, behind: 0 };
  }

  const match = /^\[(?:ahead (\d+))?(?:, )?(?:behind (\d+))?\]$/.exec(value);

  if (!match || (!match[1] && !match[2])) {
    unexpected("git branch", line);
  }

  return { ahead: Number(match[1] ?? 0), behind: Number(match[2] ?? 0) };
}

export function parseBranch({ stdout }: ParserInput): Branch[] {
  return lines(stdout).map((line) => {
    const [name, head, upstream, sha = "", track = ""] = columns(line, 5, "git branch");

    if (!name || (head !== "*" && head !== " ") || !SHA.test(sha)) {
      unexpected("git branch", line);
    }

    return {
      name,
      current: head === "*",
      upstream: upstream || null,
      sha,
      ...tracking(track, line),
    };
  });
}

export function parseStashList({ stdout }: ParserInput): Stash[] {
  return lines(stdout).map((line) => {
    const [ref = "", sha = "", message = ""] = columns(line, 3, "git stash.list");

    if (!/^stash@\{\d+\}$/.test(ref) || !SHA.test(sha)) {
      unexpected("git stash.list", line);
    }

    return { ref, sha, message };
  });
}

export function parseTag({ stdout }: ParserInput): Tag[] {
  return lines(stdout).map((line) => {
    const [name, sha = "", date] = columns(line, 3, "git tag");

    if (!name || !SHA.test(sha) || (date && !ISO_DATE.test(date))) {
      unexpected("git tag", line);
    }

    return { name, sha, date: date || null };
  });
}

export function parseRemote({ stdout }: ParserInput): Remote[] {
  const remotes = new Map<string, Remote>();

  for (const line of lines(stdout)) {
    const match = /^(\S+)\t(.+) \((fetch|push)\)$/.exec(line);

    if (!match?.[1] || !match[2]) {
      unexpected("git remote", line);
    }

    const name = match[1];
    const entry = remotes.get(name) ?? { name, fetch: null, push: null };

    if (match[3] === "fetch") {
      entry.fetch = match[2];
    } else {
      entry.push = match[2];
    }

    remotes.set(name, entry);
  }

  return [...remotes.values()];
}

export function parseRevParse({ stdout }: ParserInput): string {
  const value = stdout.trim();

  if (!value || /[\n\r\0]/.test(value)) {
    unexpected("git rev-parse", stdout);
  }

  return value;
}

export function parseLsFiles({ stdout }: ParserInput): string[] {
  return nulFields(stdout, "git ls-files").map((path) => required(path, "git ls-files", stdout));
}
