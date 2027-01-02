import { expect, test } from "bun:test";
import { renderCommand } from "@loopy/core";
import { archive, fs, git, loopy, net, sh, text } from "../src/graph";
import { argv, capture } from "./fixtures/command-capture";

test("zip exclusions trail archive operands", () => {
  const commands = argv(() =>
    archive.zip({
      args: ["test.zip", "src/a.ts"],
      flags: { exclude: "*.txt" },
    }),
  );

  expect(commands).toEqual([["zip", "test.zip", "src/a.ts", "-x", "*.txt"]]);
});

test("find predicates precede actions regardless of caller property order", () => {
  const commands = argv(() => {
    fs.find.raw({ args: ["."], flags: { print0: true, name: "*.ts", type: "f" } });
    fs.find.raw({ args: ["."], flags: { type: "f", name: "*.ts", print0: true } });
    fs.find.raw({
      args: ["."],
      flags: { exec: ["echo", "{}"], notPath: "*/vendor/*", notName: "*.txt" },
    });
    fs.find.raw({ args: ["."], flags: { prune: true, path: "vendor", mtime: "+7", size: "+1M" } });
  });

  expect(commands).toEqual([
    ["find", ".", "-name", "*.ts", "-type", "f", "-print0"],
    ["find", ".", "-name", "*.ts", "-type", "f", "-print0"],
    ["find", ".", "!", "-name", "*.txt", "!", "-path", "*/vendor/*", "-exec", "echo", "{}", ";"],
    ["find", ".", "-path", "vendor", "-mtime", "+7", "-size", "+1M", "-prune"],
  ]);
});

test("git inspection separates revisions from paths", () => {
  const commands = argv(() => {
    git.diff.raw({ revisions: ["HEAD~1", "HEAD"], paths: ["src"], flags: { stat: true } });
    git.log.raw({ revisions: ["main..HEAD"], paths: ["src"], flags: { oneline: true } });
    git.show({ revisions: ["HEAD"], paths: ["src"], flags: { stat: true } });
    git.diff.raw({ revisions: ["HEAD~1", "HEAD"] });
  });

  expect(commands).toEqual([
    ["git", "diff", "--stat", "HEAD~1", "HEAD", "--", "src"],
    ["git", "log", "--oneline", "main..HEAD", "--", "src"],
    ["git", "show", "--stat", "HEAD", "--", "src"],
    ["git", "diff", "HEAD~1", "HEAD"],
  ]);
});

test("jq named pairs retain separate keys and values", () => {
  const commands = argv(() =>
    text.jq.raw({
      args: ["$name"],
      flags: {
        argjson: { n: "2" },
        arg: { name: "a b", e: "" },
        rawInput: true,
        slurp: true,
      },
    }),
  );

  expect(commands).toEqual([
    ["jq", "-s", "-R", "--arg", "name", "a b", "--arg", "e", "", "--argjson", "n", "2", "$name"],
  ]);
});

function build(run: () => void) {
  return loopy("shell", { input: {}, run });
}

test("chmod requires a mode and one or more paths", () => {
  for (const run of [
    // @ts-expect-error Missing input.
    () => fs.chmod(),
    // @ts-expect-error Missing args.
    () => fs.chmod({}),
    // @ts-expect-error Mode without paths.
    () => fs.chmod({ args: ["755"] }),
  ]) {
    expect(() => build(run)).toThrow(
      "Command 'fs.chmod' expected at least 2 positional arguments.",
    );
  }
});

test("jq rejects malformed named pairs during graph construction", () => {
  // @ts-expect-error JavaScript callers can supply non-string named values.
  expect(() => build(() => text.jq.raw({ flags: { arg: { count: 2 } } }))).toThrow(
    "Flag '--arg' requires string values.",
  );
});

test.each(["e", "f"] as const)("only raw grepCount accepts -%s", (flag) => {
  const flags = flag === "e" ? { e: "pattern" } : { f: "patterns.txt" };
  const args = ["one", "two"] as const;

  // @ts-expect-error Explicit patterns change operand interpretation.
  expect(() => build(() => text.grepCount({ args, flags }))).toThrow(
    `Flag '${flag}' changes the parsed output format. Use .raw()`,
  );
  expect(argv(() => text.grepCount.raw({ args, flags }))).toEqual([
    ["grep", `-${flag}`, flag === "e" ? "pattern" : "patterns.txt", "--", ...args],
  ]);
});

test("parsed realpath requires one path while raw accepts several", () => {
  for (const run of [
    // @ts-expect-error Missing input.
    () => fs.realpath(),
    // @ts-expect-error Empty args.
    () => fs.realpath({ args: [] }),
    // @ts-expect-error Too many paths.
    () => fs.realpath({ args: ["one", "two"] }),
  ]) {
    expect(() => build(run)).toThrow("Command 'fs.realpath' expected 1 to 1 positional arguments.");
  }

  expect(argv(() => fs.realpath.raw({ args: ["one", "two"] }))).toEqual([
    ["realpath", "one", "two"],
  ]);
});

export function shellTypes() {
  // @ts-expect-error Git revisions and paths use separate fields.
  git.diff.raw({ args: ["HEAD"] });
  // @ts-expect-error Git revisions and paths use separate fields.
  git.log.raw({ args: ["HEAD"] });
  // @ts-expect-error Git revisions and paths use separate fields.
  git.show({ args: ["HEAD"] });
  // @ts-expect-error base64 input is a typed flag, not a bare positional.
  text.base64({ args: ["input"] });
  // @ts-expect-error staged is the sole spelling of the index diff flag.
  git.diff.raw({ flags: { cached: true } });
  // @ts-expect-error Decompression uses gzip with decompress.
  archive.gunzip();
}

test("typed shell graphs retain exact argv, command identities and execution options", () => {
  const specs = capture(() => {
    git.status.raw({ flags: { porcelain: "v2", branch: true, z: true, untrackedFiles: "all" } });
    git.log.raw({ flags: { format: "%H%x00%s", maxCount: 5 } });
    git.log.raw({ flags: { until: "yesterday", grep: "fix", firstParent: true } });
    git.worktree.list.raw({ flags: { porcelain: true } });
    git.diff.raw({ flags: { staged: true, exitCode: true, quiet: true, unified: 3 } });
    git.commit({ flags: { noVerify: true, signoff: true, file: "message" } });
    git.push({ flags: { dryRun: true, atomic: true, followTags: true } });
    fs.ls.raw({ flags: { one: true, F: true } });
    fs.find.raw({ args: ["."], flags: { name: "*.ts", print0: true } });
    text.grep.raw({ args: ["TODO", "src"], flags: { n: true, r: true } });
    text.grep.raw({ flags: { q: true, w: true, o: true, A: 1, B: 2, C: 3 } });
    fs.cp({
      args: ["one", "two", "destination"],
      flags: { recursive: true, force: false, archive: true, noClobber: true, dereference: true },
    });
    sh.run("git log --oneline -5");
    sh.exec(["printf", "%s", "hello world"], { stdin: "input", cwd: "/tmp", env: { LANG: "C" } });
    net.curl.raw({
      flags: { header: ["Accept: */*", "X-Test: yes"] },
      args: ["https://example.com"],
    });
    archive.tar({ flags: { list: true, file: "test.tar" } });
  });

  expect(specs.map((spec) => [spec.key, ...renderCommand(spec, process.platform)])).toEqual([
    ["git.status", "git", "status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"],
    ["git.log", "git", "log", "--format=%H%x00%s", "--max-count=5"],
    ["git.log", "git", "log", "--until=yesterday", "--grep=fix", "--first-parent"],
    ["git.worktree.list", "git", "worktree", "list", "--porcelain"],
    ["git.diff", "git", "diff", "--exit-code", "--quiet", "-U3", "--staged"],
    ["git.commit", "git", "commit", "--no-verify", "--signoff", "-F", "message"],
    ["git.push", "git", "push", "--dry-run", "--atomic", "--follow-tags"],
    ["fs.ls", "ls", "-1", "-F"],
    ["fs.find", "find", ".", "-name", "*.ts", "-print0"],
    ["text.grep", "grep", "-n", "-r", "--", "TODO", "src"],
    ["text.grep", "grep", "-q", "-w", "-o", "-A", "1", "-B", "2", "-C", "3"],
    ["fs.cp", "cp", "-R", "-a", "-n", "-L", "--", "one", "two", "destination"],
    ["sh.run", "git", "log", "--oneline", "-5"],
    ["sh.exec", "printf", "%s", "hello world"],
    ["net.curl", "curl", "-H", "Accept: */*", "-H", "X-Test: yes", "https://example.com"],
    ["archive.tar", "tar", "-t", "-f", "test.tar"],
  ]);
  expect(specs.find((spec) => spec.key === "sh.exec")).toMatchObject({
    stdin: "input",
    cwd: "/tmp",
    env: { LANG: "C" },
  });
});
