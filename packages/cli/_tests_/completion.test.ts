import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Registry, readDaemonFile } from "@loopy/runtime/local";
import { Effect } from "effect";
import { fixture } from "../../compiler/_tests_/fixtures/project";
import { compiledBody } from "../../runtime/_tests_/fixtures/compiled";
import { qualityTestRoot } from "../../runtime/_tests_/fixtures/quality-test-root";
import { startTestDaemon } from "../../runtime/_tests_/fixtures/server";
import { analyzeCompletion } from "../src/completion/analyze";
import { formatCandidates } from "../src/completion/scripts";
import { COMMANDS } from "../src/table";
import { CLI, capture, cli } from "./fixtures/cli";

type ShellEnv = {
  readonly cwd: string;
  readonly home: string;
  readonly binDir: string;
  readonly zdotdir?: string;
};

function makeLoopyShim(directory: string): string {
  const binDir = join(directory, "bin");
  mkdirSync(binDir, { recursive: true });
  const shim = join(binDir, "loopy");

  writeFileSync(
    shim,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} --no-env-file ${JSON.stringify(CLI)} "$@"\n`,
  );
  chmodSync(shim, 0o755);

  return binDir;
}

async function runShell(shell: "/bin/bash" | "/bin/zsh", script: string, options: ShellEnv) {
  const baseEnv = {
    PATH: `${options.binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    LANG: "C.UTF-8",
    HOME: options.cwd,
    TMPDIR: options.cwd,
    LOOPY_HOME: options.home,
  };

  const env = options.zdotdir ? { ...baseEnv, ZDOTDIR: options.zdotdir } : baseEnv;

  const child = Bun.spawn([shell, "-c", script], {
    cwd: options.cwd,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });

  const { stdout, code, stderr } = await capture(child);
  expect(code, stderr).toBe(0);
  expect(stderr).toBe("");

  return stdout;
}

function splitCases(stdout: string, count: number): string[][] {
  const blocks = stdout.split("---CASE---\n").slice(1);
  expect(blocks).toHaveLength(count);

  return blocks.map((block) => (block === "" ? [] : block.replace(/\n$/, "").split("\n")));
}

/** Loads the bash completion script once and runs multiple Tab invocations in one session. */
async function runBashSession(options: ShellEnv, cases: readonly string[][]) {
  const body = cases.flatMap((words) => [
    'printf "%s\\n" "---CASE---"',
    `COMP_WORDS=(${words.map((word) => JSON.stringify(word)).join(" ")})`,
    `COMP_CWORD=${words.length - 1}`,
    "_loopy_completion",
    'for item in "${COMPREPLY[@]}"; do printf "%s\\n" "$item"; done',
  ]);

  const script = [
    'eval "$(loopy completion bash)"',
    'complete -p loopy | grep -q "_loopy_completion" || exit 91',
    ...body,
  ].join("\n");

  return splitCases(await runShell("/bin/bash", script, options), cases.length);
}

/** Loads the zsh completion script once and runs multiple Tab invocations in one session. */
async function runZshSession(
  options: ShellEnv & { readonly zdotdir: string },
  cases: readonly string[][],
  mode: "eval" | "fpath" = "eval",
) {
  const setup =
    mode === "fpath"
      ? [
          'mkdir -p "$ZDOTDIR/fpath"',
          'loopy completion zsh > "$ZDOTDIR/fpath/_loopy"',
          'fpath=("$ZDOTDIR/fpath" $fpath)',
          'autoload -Uz compinit && compinit -u -d "$ZDOTDIR/.zcompdump"',
          '[[ "${_comps[loopy]}" == "_loopy" ]] || exit 92',
        ]
      : [
          'autoload -Uz compinit && compinit -u -d "$ZDOTDIR/.zcompdump"',
          'eval "$(loopy completion zsh)"',
          '[[ "${_comps[loopy]}" == "_loopy" ]] || exit 92',
        ];

  const body = cases.flatMap((words) => [
    'print -r -- "---CASE---"',
    `words=(${words.map((word) => JSON.stringify(word)).join(" ")})`,
    `CURRENT=${words.length}`,
    "_loopy",
  ]);

  const script = [
    ...setup,
    '_describe() { local arr="$argv[-1]"; print -rl -- "${(@P)arr}"; }',
    ...body,
  ].join("\n");

  return splitCases(await runShell("/bin/zsh", script, options), cases.length);
}

async function savedDaemonFixture() {
  const cwd = qualityTestRoot("completion");
  const home = join(cwd, "daemon home");
  const registry = await Effect.runPromise(Registry.make(home));
  const file = join(cwd, "deploy-app.loopy.ts");

  const project = await compiledBody("deploy-app", file, {
    description: "Deploy an app",
    input: {
      env: "string",
      count: "number",
      "tag?": "string",
      "dryRun?": "boolean",
      home: "string",
      "help?": "boolean",
    },
  });

  const global = await compiledBody("global-sync", join(cwd, "global-sync.loopy.ts"), {
    description: "Sync global state",
    scope: "global",
    input: { target: "string", "verbose?": "boolean", "cwd?": "string" },
  });

  await Effect.runPromise(registry.save(project));
  await Effect.runPromise(registry.save(global));

  // Completion must read the saved schema even if its author file has changed.
  const trapMarker = join(cwd, "trap.txt");
  writeFileSync(
    file,
    `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(trapMarker)}, "executed");
export default {};`,
  );

  await startTestDaemon({ cwd, home });

  return { cwd, home, trapMarker };
}

const GLOBAL_FLAGS = ["--home", "--cwd", "--require-daemon", "--help"];

const RUN_FLAGS = ["--wait", "--output-only"];

const INPUT_FLAGS = ["--input-json", "--input-file"];

function staticValues(shell: "bash" | "zsh", ...words: string[]) {
  const query = analyzeCompletion(COMMANDS, shell, words.length, ["loopy", ...words]);

  if (query.kind !== "static") {
    throw new Error(`Expected static completions, got ${query.kind}`);
  }

  return query.candidates.map(({ value }) => value);
}

test("completion handles shell-specific word breaks and skips daemon lookups for JSON input", () => {
  const top = staticValues("zsh", "");
  expect(top).toContain("completion");
  expect(top).not.toContain("__complete");
  expect(staticValues("zsh", "daemon", "s")).toEqual(["status", "stop"]);
  expect(staticValues("zsh", "completion", "")).toEqual(["zsh", "bash"]);
  expect(staticValues("zsh", "--home", "")).toEqual([]);
  expect(staticValues("zsh", "graph", "app", "--format", "t")).toEqual(["text"]);
  expect(staticValues("zsh", "graph", "app", "--format=j")).toEqual(["--format=json"]);
  expect(staticValues("bash", "graph", "app", "--format", "=", "j")).toEqual(["json"]);
  expect(staticValues("bash", "graph", "app", "--format", "=")).toEqual(["=json", "=text"]);

  for (const flag of ["--input-json={}", "--input-file=config.json"]) {
    expect(staticValues("zsh", flag, "run", "global-sync", "--")).toEqual([
      ...RUN_FLAGS,
      ...GLOBAL_FLAGS,
    ]);
    expect(staticValues("bash", "run", "global-sync", flag, "--wait", "--")).toEqual([
      "--output-only",
      ...GLOBAL_FLAGS,
    ]);
  }
});

test("a partial command after the cursor can set the home without discarding candidates", () => {
  for (const shell of ["bash", "zsh"] as const) {
    expect(
      analyzeCompletion(COMMANDS, shell, 2, [
        "loopy",
        "run",
        "dep",
        "--home",
        "/other-home",
        "--cwd",
      ]),
    ).toMatchObject({ kind: "slugs", prefix: "dep", home: "/other-home" });
  }

  const beforeRun = analyzeCompletion(COMMANDS, "zsh", 1, [
    "loopy",
    "--",
    "run",
    "deploy-app",
    "--dryRun",
    "true",
  ]);

  expect(beforeRun).toMatchObject({
    kind: "static",
    candidates: expect.arrayContaining([expect.objectContaining({ value: "--home" })]),
  });
});

test("formatCandidates strips control characters for zsh and bash", () => {
  expect(formatCandidates("zsh", [{ value: "--env", description: "line1\nline2\tmore" }])).toBe(
    "--env\tline1 line2 more",
  );
  expect(formatCandidates("bash", [{ value: "--env", description: "required string" }])).toBe(
    "--env",
  );
});

test("completion CLI rejects unsupported shells with an actionable error", async () => {
  const f = fixture("bad-shell", "run: () => null");
  const result = await cli(f, "completion", "fish");
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("Use loopy completion zsh or loopy completion bash.");
});

test("bash adapter completes saved slugs and input flags in isolated home and unrelated cwd without side effects", async () => {
  const f = await savedDaemonFixture();
  const binDir = makeLoopyShim(qualityTestRoot("completion-bash-bin"));
  const unrelatedCwd = qualityTestRoot("completion-bash-unrelated", { outsideCheckout: true });

  const projectResults = await runBashSession({ cwd: f.cwd, home: f.home, binDir }, [
    ["loopy", "run", ""],
    ["loopy", "run", "dep"],
    ["loopy", "schedule", ""],
    ["loopy", "runs", "gl"],
    ["loopy", "graph", ""],
    ["loopy", "run", "deploy-app", "--"],
    ["loopy", "run", "deploy-app", "--e"],
    ["loopy", "run", "deploy-app", "--env", "=", "prod", "--count", "-2", "--"],
    ["loopy", "run", "deploy-app", "--env", ""],
    ["loopy", "run", "deploy-app", "--dryRun", "=", "t"],
    ["loopy", "run", "deploy-app", "--", "--"],
    ["loopy", "--home", "=", f.home, "run", "deploy-app", "--", "--h"],
  ]);

  expect(projectResults).toEqual([
    ["deploy-app", "global-sync"],
    ["deploy-app"],
    ["deploy-app", "global-sync"],
    ["global-sync"],
    ["deploy-app", "global-sync"],
    ["--count", "--env", "--dryRun", "--tag", ...INPUT_FLAGS, ...RUN_FLAGS, "--", ...GLOBAL_FLAGS],
    ["--env"],
    ["--dryRun", "--tag", ...RUN_FLAGS, "--", ...GLOBAL_FLAGS],
    [],
    ["true"],
    ["--count", "--env", "--home", "--dryRun", "--help", "--tag"],
    ["--home", "--help"],
  ]);

  const unrelatedResults = await runBashSession({ cwd: unrelatedCwd, home: f.home, binDir }, [
    ["loopy", "run", ""],
    ["loopy", "run", "global-sync", "--"],
    ["loopy", "run", "global-sync", "--", "--c"],
  ]);

  expect(unrelatedResults).toEqual([
    ["deploy-app", "global-sync"],
    ["--target", "--verbose", ...INPUT_FLAGS, ...RUN_FLAGS, "--", ...GLOBAL_FLAGS],
    ["--cwd"],
  ]);

  expect(JSON.parse((await cli(f, "runs")).stdout)).toEqual([]);
  expect(existsSync(f.trapMarker)).toBe(false);
}, 15_000);

test("zsh adapter completes saved slugs and input flags via eval and fpath in isolated home and unrelated cwd without side effects", async () => {
  const f = await savedDaemonFixture();
  const binDir = makeLoopyShim(qualityTestRoot("completion-zsh-bin"));
  const zdotdir = qualityTestRoot("completion-zdotdir");
  const unrelatedCwd = qualityTestRoot("completion-zsh-unrelated", { outsideCheckout: true });

  const [slugs, flags, inlineBool, afterSep] = await runZshSession(
    { cwd: f.cwd, home: f.home, binDir, zdotdir },
    [
      ["loopy", "run", ""],
      ["loopy", "run", "deploy-app", "--"],
      ["loopy", "run", "deploy-app", "--dryRun=t"],
      ["loopy", "run", "deploy-app", "--", "--h"],
    ],
    "eval",
  );

  expect(slugs).toEqual(["deploy-app:Deploy an app", "global-sync:Sync global state"]);
  expect(flags?.slice(0, 4)).toEqual([
    "--count:required number",
    "--env:required string",
    "--dryRun:optional boolean",
    "--tag:optional string",
  ]);
  expect(flags).toContain("--:Pass reserved input flags (--home, --help)");
  expect(flags?.find((item) => item.startsWith("--home:"))).toContain(
    "use -- --home for workflow input",
  );
  expect(inlineBool).toEqual(["--dryRun=true"]);
  expect(afterSep).toEqual(["--home:required string", "--help:optional boolean"]);

  const [fpathSlugs, fpathFlags] = await runZshSession(
    { cwd: f.cwd, home: f.home, binDir, zdotdir: qualityTestRoot("completion-zdotdir-fpath") },
    [
      ["loopy", "run", "dep"],
      ["loopy", "run", "deploy-app", "--e"],
    ],
    "fpath",
  );

  expect(fpathSlugs).toEqual(["deploy-app:Deploy an app"]);
  expect(fpathFlags).toEqual(["--env:required string"]);

  const [unrelatedSlugs, unrelatedAfterSep, repeatedInput] = await runZshSession(
    { cwd: unrelatedCwd, home: f.home, binDir, zdotdir },
    [
      ["loopy", "run", ""],
      ["loopy", "run", "global-sync", "--", "--c"],
      ["loopy", "--target=alpha", "run", "global-sync", "--t"],
    ],
    "eval",
  );

  expect(repeatedInput).toEqual([]);
  expect(unrelatedSlugs).toEqual(["deploy-app:Deploy an app", "global-sync:Sync global state"]);
  expect(unrelatedAfterSep).toEqual(["--cwd:optional string"]);

  expect(JSON.parse((await cli(f, "runs")).stdout)).toEqual([]);
  expect(existsSync(f.trapMarker)).toBe(false);
}, 15_000);

test("tabbing when the daemon is stopped never spawns a daemon and still completes static flags", async () => {
  const f = fixture("stopped-daemon", "run: () => null");
  const binDir = makeLoopyShim(qualityTestRoot("stopped-bin"));
  const env = { cwd: f.cwd, home: f.home, binDir };

  expect(readDaemonFile(f.home)).toBeUndefined();

  const results = await runBashSession(env, [
    ["loopy", "run", ""],
    ["loopy", "run", "missing", "--"],
  ]);

  expect(results).toEqual([[], [...INPUT_FLAGS, ...RUN_FLAGS, ...GLOBAL_FLAGS]]);
  expect(readDaemonFile(f.home)).toBeUndefined();
});

const PTY_DRIVER = String.raw`
import fcntl, json, os, pty, select, struct, subprocess, sys, termios, time

shell = sys.argv[1]
flags = ["--noprofile", "--norc"] if shell.endswith("/bash") else ["-f"]
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 200, 0, 0))
child = subprocess.Popen([shell, *flags, "-i"], stdin=slave, stdout=slave, stderr=slave)
os.close(slave)
buffer = b""

def read_until(marker):
 global buffer
 deadline = time.monotonic() + 8
 while marker not in buffer:
  remaining = max(0, deadline - time.monotonic())
  if not select.select([master], [], [], remaining)[0]:
   raise RuntimeError(repr(buffer))
  buffer += os.read(master, 4096)
 before, buffer = buffer.split(marker, 1)
 return before

try:
 os.write(master, b"source ./completion.rc\n")
 read_until(b"loopy-test> ")
 for prefix in json.loads(sys.argv[2]):
  os.write(master, prefix.encode() + b"\t\n")
  read_until(b"\r\nINSERTED:")
  print(read_until(b"\r\n").decode().strip())
  read_until(b"loopy-test> ")
finally:
 child.kill()
 child.wait()
 os.close(master)
`;

async function completeInTerminal(
  shell: "bash" | "zsh",
  { cwd, home, binDir }: ShellEnv,
  cases: readonly string[],
) {
  const insertion =
    shell === "bash"
      ? 'local entry; entry="$(history 1)"; printf "\\nINSERTED:loopy %s\\n" "${entry#*  loopy }"'
      : 'printf "\\nINSERTED:%s\\n" "$LOOPY_LINE"';

  const setup = [
    ...(shell === "zsh"
      ? [
          "autoload -Uz compinit && compinit -u -D",
          "_loopy_record() { LOOPY_LINE=$BUFFER; zle .accept-line; }",
          "zle -N _loopy_record",
          "bindkey '^J' _loopy_record",
        ]
      : ["set -o history"]),
    `loopy() { if [[ "$1" == __complete ]]; then command loopy "$@"; else ${insertion}; fi; }`,
    `eval "$(command loopy completion ${shell})"`,
    "PS1='loopy-test> '",
  ].join("\n");

  writeFileSync(join(cwd, "completion.rc"), setup);

  const child = Bun.spawn(["python3", "-c", PTY_DRIVER, `/bin/${shell}`, JSON.stringify(cases)], {
    cwd,
    env: {
      PATH: `${binDir}:${process.env.PATH}`,
      HOME: cwd,
      ZDOTDIR: cwd,
      HISTFILE: "/dev/null",
      LANG: "C.UTF-8",
      TERM: "xterm",
      LOOPY_HOME: home,
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });

  const { stdout, stderr, code } = await capture(child);

  expect(stderr).toBe("");
  expect(code).toBe(0);

  return stdout.trimEnd().split("\n");
}

test("Tab inserts one inline value and resolves quoted and escaped relative context in Bash and Zsh", async () => {
  const f = await savedDaemonFixture();
  const binDir = makeLoopyShim(qualityTestRoot("completion-terminal-bin"));
  const cwd = join(f.cwd, "terminal");
  mkdirSync(cwd);
  mkdirSync(join(f.cwd, "run workspace"));

  const options = { cwd, home: join(cwd, "unused home"), binDir };
  const quoted = 'loopy --home "../daemon home" --cwd=../run\\ workspace run ';
  const escaped = "loopy --home=../daemon\\ home --cwd '../run workspace' run ";

  const cases = [
    `${quoted}gl`,
    `${escaped}dep`,
    `${quoted}global-sync --verbose=t`,
    `${escaped}global-sync --verbose=f`,
  ];

  for (const shell of ["bash", "zsh"] as const) {
    expect(await completeInTerminal(shell, options, cases)).toEqual([
      `${quoted}global-sync`,
      `${escaped}deploy-app`,
      `${quoted}global-sync --verbose=true`,
      `${escaped}global-sync --verbose=false`,
    ]);
  }
}, 30_000);
