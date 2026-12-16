import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RecordSpec } from "@loopy/core";
import { readDaemonFile } from "@loopy/runtime/local";
import { fixture } from "../../compiler/_tests_/fixtures/project";
import { qualityTestRoot } from "../../runtime/_tests_/fixtures/quality-test-root";
import { startTestDaemon } from "../../runtime/_tests_/fixtures/server";
import { run as runCommand } from "../src/commands/run";
import { analyzeCompletion } from "../src/completion/analyze";
import { inputValueCandidates, runFlagCandidates } from "../src/completion/candidates";
import { formatCandidates } from "../src/completion/scripts";
import { COMMANDS } from "../src/table";
import { usage } from "../src/usage";
import { CLI, cli } from "./fixtures/cli";

const SAMPLE_SPEC: RecordSpec = {
  env: "string",
  count: "number",
  "tag?": "string",
  "dryRun?": "boolean",
  home: "string",
  "help?": "boolean",
};

type ShellEnv = {
  readonly cwd: string;
  readonly home: string;
  readonly binDir: string;
  readonly zdotdir?: string;
};

type CompletionCase = {
  readonly words: readonly string[];
  readonly cword: number;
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

  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);

  return { stdout, stderr, code };
}

function splitCases(stdout: string, count: number): string[][] {
  const blocks = stdout.split("---CASE---\n").slice(1);
  expect(blocks).toHaveLength(count);

  return blocks.map((block) => (block === "" ? [] : block.replace(/\n$/, "").split("\n")));
}

/** Loads the bash completion script once and runs multiple Tab invocations in one session. */
async function runBashSession(options: ShellEnv, cases: readonly CompletionCase[]) {
  const body = cases.flatMap(({ words, cword }) => [
    'printf "%s\\n" "---CASE---"',
    `COMP_WORDS=(${words.map((word) => JSON.stringify(word)).join(" ")})`,
    `COMP_CWORD=${cword}`,
    "_loopy_completion",
    'for item in "${COMPREPLY[@]}"; do printf "%s\\n" "$item"; done',
  ]);

  const script = [
    'eval "$(loopy completion bash)"',
    'complete -p loopy | grep -q "_loopy_completion" || exit 91',
    ...body,
  ].join("\n");

  const result = await runShell("/bin/bash", script, options);
  expect(result.code).toBe(0);
  expect(result.stderr).toBe("");

  return splitCases(result.stdout, cases.length);
}

/** Loads the zsh completion script once and runs multiple Tab invocations in one session. */
async function runZshSession(
  options: ShellEnv & { readonly zdotdir: string },
  cases: readonly CompletionCase[],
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

  const body = cases.flatMap(({ words, cword }) => [
    'print -r -- "---CASE---"',
    `words=(${words.map((word) => JSON.stringify(word)).join(" ")})`,
    `CURRENT=${cword + 1}`,
    "_loopy",
  ]);

  const script = [
    ...setup,
    '_describe() { local arr="$argv[-1]"; print -rl -- "${(@P)arr}"; }',
    ...body,
  ].join("\n");

  const result = await runShell("/bin/zsh", script, options);
  expect(result.code).toBe(0);
  expect(result.stderr).toBe("");

  return splitCases(result.stdout, cases.length);
}

async function savedDaemonFixture() {
  const seed = fixture("deploy-app", "run: () => null");
  const f = { ...seed, home: join(seed.cwd, "daemon home") };
  const marker = join(f.cwd, "ran.txt");
  const trapMarker = join(f.cwd, "trap.txt");

  writeFileSync(
    f.file,
    `import { loopy, sh } from "@hatimcodes/loopy";
export default loopy("deploy-app", {
  description: "Deploy an app",
  input: {
    env: "string",
    count: "number",
    "tag?": "string",
    "dryRun?": "boolean",
    home: "string",
    "help?": "boolean",
  },
  run: ({ input }) => {
    sh(["sh", "-c", "echo ran > ${marker}"]);
    return input.get("env");
  },
});`,
  );

  const globalFile = join(f.cwd, "global-sync.loopy.ts");

  writeFileSync(
    globalFile,
    `import { loopy } from "@hatimcodes/loopy";
export default loopy("global-sync", {
  description: "Sync global state",
  scope: "global",
  input: {
    target: "string",
    "verbose?": "boolean",
    "cwd?": "string",
  },
  run: ({ input }) => input.get("target"),
});`,
  );

  writeFileSync(
    join(f.cwd, "trap.loopy.ts"),
    `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(trapMarker)}, "executed");
export default {};`,
  );

  await startTestDaemon(f);
  expect((await cli(f, "save", f.file)).code).toBe(0);
  expect((await cli(f, "save", globalFile)).code).toBe(0);

  return { ...f, marker, trapMarker };
}

test("usage lists completion command and hides internal __complete", () => {
  const help = usage(COMMANDS);
  expect(help).toContain("loopy completion <shell>");
  expect(help).not.toContain("__complete");
});

test("analyzeCompletion handles commands, subcommands, choices, prefixes, and normal CLI syntax", () => {
  const top = analyzeCompletion(COMMANDS, "zsh", 1, ["loopy", ""]);
  expect(top.kind).toBe("static");

  if (top.kind === "static") {
    const values = top.candidates.map((candidate) => candidate.value);
    expect(values).toContain("run");
    expect(values).toContain("completion");
    expect(values).not.toContain("__complete");
  }

  for (const shell of ["bash", "zsh"] as const) {
    expect(
      analyzeCompletion(COMMANDS, shell, 2, ["loopy", "run", "", "--home", "/other-home", "--cwd"]),
    ).toMatchObject({ kind: "slugs", home: "/other-home" });
  }

  const beforeRun = analyzeCompletion(COMMANDS, "zsh", 1, [
    "loopy",
    "--",
    "run",
    "my-script",
    "--dry-run",
    "true",
  ]);

  expect(
    beforeRun.kind === "static" && beforeRun.candidates.some(({ value }) => value === "--home"),
  ).toBe(true);
  expect(analyzeCompletion(COMMANDS, "bash", 2, ["loopy", "run", "", "--cwd"]).kind).toBe("slugs");

  expect(analyzeCompletion(COMMANDS, "zsh", 2, ["loopy", "daemon", "s"])).toEqual({
    kind: "static",
    candidates: [
      { value: "status", description: expect.any(String) },
      { value: "stop", description: expect.any(String) },
    ],
  });

  expect(analyzeCompletion(COMMANDS, "zsh", 2, ["loopy", "completion", ""])).toEqual({
    kind: "static",
    candidates: [
      { value: "zsh", description: expect.any(String) },
      { value: "bash", description: expect.any(String) },
    ],
  });

  expect(analyzeCompletion(COMMANDS, "zsh", 4, ["loopy", "graph", "app", "--format", "t"])).toEqual(
    {
      kind: "static",
      candidates: [{ value: "text" }],
    },
  );

  expect(analyzeCompletion(COMMANDS, "zsh", 3, ["loopy", "graph", "app", "--format=j"])).toEqual({
    kind: "static",
    candidates: [{ value: "--format=json" }],
  });

  expect(
    analyzeCompletion(COMMANDS, "bash", 5, ["loopy", "graph", "app", "--format", "=", "j"]),
  ).toEqual({
    kind: "static",
    candidates: [{ value: "json" }],
  });

  expect(
    analyzeCompletion(COMMANDS, "bash", 4, ["loopy", "graph", "app", "--format", "="]),
  ).toEqual({
    kind: "static",
    candidates: [{ value: "=json" }, { value: "=text" }],
  });

  expect(
    analyzeCompletion(COMMANDS, "zsh", 4, ["loopy", "--home", "/tmp/h", "run", "dep"]),
  ).toEqual({
    kind: "slugs",
    prefix: "dep",
    home: "/tmp/h",
    cwd: undefined,
  });

  expect(
    analyzeCompletion(COMMANDS, "bash", 5, ["loopy", "--home", "=", "/tmp/h", "run", "dep"]),
  ).toEqual({
    kind: "slugs",
    prefix: "dep",
    home: "/tmp/h",
    cwd: undefined,
  });

  expect(analyzeCompletion(COMMANDS, "zsh", 4, ["loopy", "run", "deploy", "--env", ""])).toEqual({
    kind: "input-value",
    slug: "deploy",
    inputName: "env",
    prefix: "",
    style: "plain",
    home: undefined,
    cwd: undefined,
  });

  expect(analyzeCompletion(COMMANDS, "zsh", 2, ["loopy", "--home", ""])).toEqual({
    kind: "static",
    candidates: [],
  });
});

test("completion shares input tracking across the command path and skips graph queries for JSON input", () => {
  expect(
    analyzeCompletion(COMMANDS, "zsh", 4, ["loopy", "--target=alpha", "run", "global-sync", "--t"]),
  ).toMatchObject({
    kind: "run-flags",
    usedInputs: new Set(["target"]),
  });

  for (const flag of ["--input-json={}", "--input-file=config.json"]) {
    expect(
      analyzeCompletion(COMMANDS, "zsh", 4, ["loopy", flag, "run", "global-sync", "--"]),
    ).toMatchObject({
      kind: "static",
      candidates: [
        { value: "--wait" },
        { value: "--output-only" },
        { value: "--home" },
        { value: "--cwd" },
        { value: "--require-daemon" },
        { value: "--help" },
      ],
    });
  }
});

test("runFlagCandidates orders required before optional, avoids collisions before --, and unlocks them after --", () => {
  const before = runFlagCandidates({
    command: runCommand,
    inputSpec: SAMPLE_SPEC,
    prefix: "--",
    afterSeparator: false,
    usedOptions: new Set(),
    usedInputs: new Set(),
  });

  expect(before.map((candidate) => candidate.value)).toEqual([
    "--count",
    "--env",
    "--dryRun",
    "--tag",
    "--input-json",
    "--input-file",
    "--wait",
    "--output-only",
    "--",
    "--home",
    "--cwd",
    "--require-daemon",
    "--help",
  ]);
  expect(before[0]?.description).toBe("required number");
  expect(before[2]?.description).toBe("optional boolean");
  expect(before.find((candidate) => candidate.value === "--home")?.description).toContain(
    "use -- --home for workflow input",
  );

  const after = runFlagCandidates({
    command: runCommand,
    inputSpec: SAMPLE_SPEC,
    prefix: "--",
    afterSeparator: true,
    usedOptions: new Set(["home"]),
    usedInputs: new Set(["env"]),
  });

  expect(after.map((candidate) => candidate.value)).toEqual([
    "--count",
    "--home",
    "--dryRun",
    "--help",
    "--tag",
  ]);

  const withNamedInput = runFlagCandidates({
    command: runCommand,
    inputSpec: SAMPLE_SPEC,
    prefix: "--",
    afterSeparator: false,
    usedOptions: new Set(),
    usedInputs: new Set(["env"]),
  });

  expect(withNamedInput.map((candidate) => candidate.value)).not.toContain("--env");
  expect(withNamedInput.map((candidate) => candidate.value)).not.toContain("--input-json");
  expect(withNamedInput.map((candidate) => candidate.value)).not.toContain("--input-file");
  expect(withNamedInput.map((candidate) => candidate.value)).toContain("--wait");

  const withJsonInput = runFlagCandidates({
    command: runCommand,
    inputSpec: SAMPLE_SPEC,
    prefix: "--",
    afterSeparator: false,
    usedOptions: new Set(["input-json", "wait"]),
    usedInputs: new Set(),
  });

  expect(withJsonInput.map((candidate) => candidate.value)).toEqual([
    "--output-only",
    "--home",
    "--cwd",
    "--require-daemon",
    "--help",
  ]);

  const schemaInput = runFlagCandidates({
    command: runCommand,
    inputSpec: "schema",
    prefix: "--",
    afterSeparator: false,
    usedOptions: new Set(),
    usedInputs: new Set(),
  });

  expect(schemaInput.map((candidate) => candidate.value)).toEqual([
    "--input-json",
    "--input-file",
    "--wait",
    "--output-only",
    "--home",
    "--cwd",
    "--require-daemon",
    "--help",
  ]);

  expect(
    inputValueCandidates({
      inputSpec: SAMPLE_SPEC,
      inputName: "dryRun",
      prefix: "t",
      style: "full",
      optionPrefix: "--dryRun",
    }),
  ).toEqual([{ value: "--dryRun=true" }]);
  expect(
    inputValueCandidates({
      inputSpec: SAMPLE_SPEC,
      inputName: "env",
      prefix: "",
      style: "plain",
    }),
  ).toEqual([]);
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
    { words: ["loopy", "run", ""], cword: 2 },
    { words: ["loopy", "run", "dep"], cword: 2 },
    { words: ["loopy", "schedule", ""], cword: 2 },
    { words: ["loopy", "runs", "gl"], cword: 2 },
    { words: ["loopy", "graph", ""], cword: 2 },
    { words: ["loopy", "run", "deploy-app", "--"], cword: 3 },
    { words: ["loopy", "run", "deploy-app", "--e"], cword: 3 },
    {
      words: ["loopy", "run", "deploy-app", "--env", "=", "prod", "--count", "-2", "--"],
      cword: 8,
    },
    { words: ["loopy", "run", "deploy-app", "--dryRun", "=", "t"], cword: 5 },
    { words: ["loopy", "run", "deploy-app", "--", "--"], cword: 4 },
    {
      words: ["loopy", "--home", "=", f.home, "run", "deploy-app", "--", "--h"],
      cword: 7,
    },
  ]);

  expect(projectResults).toEqual([
    ["deploy-app", "global-sync"],
    ["deploy-app"],
    ["deploy-app", "global-sync"],
    ["global-sync"],
    ["deploy-app", "global-sync"],
    [
      "--count",
      "--env",
      "--dryRun",
      "--tag",
      "--input-json",
      "--input-file",
      "--wait",
      "--output-only",
      "--",
      "--home",
      "--cwd",
      "--require-daemon",
      "--help",
    ],
    ["--env"],
    [
      "--dryRun",
      "--tag",
      "--wait",
      "--output-only",
      "--",
      "--home",
      "--cwd",
      "--require-daemon",
      "--help",
    ],
    ["true"],
    ["--count", "--env", "--home", "--dryRun", "--help", "--tag"],
    ["--home", "--help"],
  ]);

  const unrelatedResults = await runBashSession({ cwd: unrelatedCwd, home: f.home, binDir }, [
    { words: ["loopy", "run", ""], cword: 2 },
    { words: ["loopy", "run", "global-sync", "--"], cword: 3 },
    { words: ["loopy", "run", "global-sync", "--", "--c"], cword: 4 },
  ]);

  expect(unrelatedResults).toEqual([
    ["deploy-app", "global-sync"],
    [
      "--target",
      "--verbose",
      "--input-json",
      "--input-file",
      "--wait",
      "--output-only",
      "--",
      "--home",
      "--cwd",
      "--require-daemon",
      "--help",
    ],
    ["--cwd"],
  ]);

  expect(JSON.parse((await cli(f, "runs")).stdout)).toEqual([]);
  expect(existsSync(f.marker)).toBe(false);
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
      { words: ["loopy", "run", ""], cword: 2 },
      { words: ["loopy", "run", "deploy-app", "--"], cword: 3 },
      { words: ["loopy", "run", "deploy-app", "--dryRun=t"], cword: 3 },
      { words: ["loopy", "run", "deploy-app", "--", "--h"], cword: 4 },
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
  expect(inlineBool).toEqual(["--dryRun=true"]);
  expect(afterSep).toEqual(["--home:required string", "--help:optional boolean"]);

  const [fpathSlugs, fpathFlags] = await runZshSession(
    { cwd: f.cwd, home: f.home, binDir, zdotdir: qualityTestRoot("completion-zdotdir-fpath") },
    [
      { words: ["loopy", "run", "dep"], cword: 2 },
      { words: ["loopy", "run", "deploy-app", "--e"], cword: 3 },
    ],
    "fpath",
  );

  expect(fpathSlugs).toEqual(["deploy-app:Deploy an app"]);
  expect(fpathFlags).toEqual(["--env:required string"]);

  const [unrelatedSlugs, unrelatedAfterSep, repeatedInput] = await runZshSession(
    { cwd: unrelatedCwd, home: f.home, binDir, zdotdir },
    [
      { words: ["loopy", "run", ""], cword: 2 },
      { words: ["loopy", "run", "global-sync", "--", "--c"], cword: 4 },
      { words: ["loopy", "--target=alpha", "run", "global-sync", "--t"], cword: 4 },
    ],
    "eval",
  );

  expect(repeatedInput).toEqual([]);
  expect(unrelatedSlugs).toEqual(["deploy-app:Deploy an app", "global-sync:Sync global state"]);
  expect(unrelatedAfterSep).toEqual(["--cwd:optional string"]);

  expect(JSON.parse((await cli(f, "runs")).stdout)).toEqual([]);
  expect(existsSync(f.marker)).toBe(false);
  expect(existsSync(f.trapMarker)).toBe(false);
}, 15_000);

test("tabbing when the daemon is stopped never spawns a daemon and still completes static flags", async () => {
  const f = fixture("stopped-daemon", "run: () => null");
  const binDir = makeLoopyShim(qualityTestRoot("stopped-bin"));
  const env = { cwd: f.cwd, home: f.home, binDir };

  expect(readDaemonFile(f.home)).toBeUndefined();

  const results = await runBashSession(env, [
    { words: ["loopy", "run", ""], cword: 2 },
    { words: ["loopy", "run", "missing", "--"], cword: 3 },
  ]);

  expect(results).toEqual([
    [],
    [
      "--input-json",
      "--input-file",
      "--wait",
      "--output-only",
      "--home",
      "--cwd",
      "--require-daemon",
      "--help",
    ],
  ]);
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
  const capture =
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
    `loopy() { if [[ "$1" == __complete ]]; then command loopy "$@"; else ${capture}; fi; }`,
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

  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);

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
