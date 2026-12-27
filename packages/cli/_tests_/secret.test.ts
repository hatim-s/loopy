import { expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { readDaemonFile } from "@loopy/runtime/local";
import { Effect } from "effect";
import { qualityTestRoot } from "../../runtime/_tests_/fixtures/quality-test-root";
import { fixtureSecretStore } from "../../runtime/_tests_/fixtures/secret-store";
import { startTestDaemon } from "../../runtime/_tests_/fixtures/server";
import { onCleanup } from "../../runtime/_tests_/fixtures/test-scope";
import { until } from "../../runtime/_tests_/fixtures/wait";
import { cli, spawnCli } from "./fixtures/cli";

const READER = resolve(import.meta.dir, "fixtures/secret-reader.ts");

// The terminal fixture requires python3 and its standard-library pty module on PATH.
for (const mode of ["pipe", "terminal"] as const) {
  test(`interrupting a ${mode} secret reader releases fixture stdin`, async () => {
    const root = qualityTestRoot("secret-interrupt");

    const argv =
      mode === "pipe"
        ? [process.execPath, "--no-env-file", READER, mode]
        : [
            "python3",
            "-c",
            `import os,pty,subprocess,sys,threading
master,slave=pty.openpty()
def drain():
 try:
  while os.read(master,4096): pass
 except OSError: pass
threading.Thread(target=drain,daemon=True).start()
try:
 result=subprocess.run([sys.argv[1],"--no-env-file",sys.argv[2],sys.argv[3]],stdin=slave,stderr=slave,stdout=subprocess.PIPE,timeout=10)
 sys.stdout.buffer.write(result.stdout)
 sys.exit(result.returncode)
finally:
 os.close(slave)
 os.close(master)`,
            process.execPath,
            READER,
            mode,
          ];

    const child = Bun.spawn(argv, {
      cwd: root,
      env: { PATH: process.env.PATH, HOME: root, TMPDIR: root, LOOPY_HOME: root },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });

    onCleanup(async () => {
      child.stdin.end();
      child.kill();
      await child.exited;
    });

    const stdout = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);
    const state = JSON.parse(stdout);
    expect(state.after).toBe(state.before);
    expect(state.paused).toBe(true);
    expect(state.rawAfter).toBe(state.rawBefore);
  });
}

test("oversized endless secret input releases stdin and exits with a typed failure", async () => {
  const root = qualityTestRoot("secret-overflow");
  const producer = Bun.spawn(["yes"], { cwd: root, stdout: "pipe", stderr: "ignore" });

  const child = spawnCli(
    { cwd: root, home: root },
    ["secret", "set", "FOO_TOKEN", "--stdin"],
    producer.stdout,
  );

  onCleanup(async () => {
    child.kill();
    producer.kill();
    await Promise.all([child.exited, producer.exited]);
  });

  // A real deadline: the failure under test is the reader never stopping.
  const deadline = setTimeout(() => child.kill(), 5000);
  onCleanup(() => clearTimeout(deadline));
  const stderr = await new Response(child.stderr).text();
  expect(await child.exited).toBe(1);
  expect(stderr).toContain("Secret input exceeds 64 KiB.");
});

test("invalid piped secret input never appears in command output", async () => {
  const cwd = qualityTestRoot("secret-invalid-input");

  const invalid = [
    [Buffer.from("hidden-marker\0\n"), "no NUL bytes"],
    [Buffer.concat([Buffer.from("hidden-marker"), Buffer.from([0xff])]), "valid UTF-8"],
  ] as const;

  for (const [input, error] of invalid) {
    const child = spawnCli({ cwd, home: cwd }, ["secret", "set", "TOKEN", "--stdin"], "pipe");
    child.stdin.write(input);
    child.stdin.end();

    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);

    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain(error);
    expect(stderr).not.toContain("hidden-marker");
  }
});

test("CLI stdin entry and name-only listing do not disclose values", async () => {
  const cwd = qualityTestRoot("secret-cli");
  const home = join(cwd, "home");
  const keyringDir = join(cwd, "keyring");
  const place = { cwd, home, keyringDir };
  const secretStore = fixtureSecretStore(home, keyringDir);
  const daemon = spawnCli(place, ["daemon", "run", "--port", "0"], "ignore");

  onCleanup(async () => {
    daemon.kill("SIGTERM");
    await daemon.exited;
  });

  await until("daemon discovery", async () => {
    if (daemon.exitCode !== null) {
      throw new Error(`Fixture daemon exited. ${await new Response(daemon.stderr).text()}`);
    }

    return readDaemonFile(home);
  });
  const child = spawnCli(place, ["secret", "set", "orbit-cookie", "--stdin"], "pipe");
  child.stdin.write("sensitive-marker\n");
  child.stdin.end();
  expect(await child.exited).toBe(0);
  expect(await new Response(child.stdout).text()).not.toContain("sensitive-marker");
  expect(await new Response(child.stderr).text()).not.toContain("sensitive-marker");
  expect(await Effect.runPromise(secretStore.values(["orbit-cookie"]))).toEqual({
    "orbit-cookie": "sensitive-marker",
  });

  const add = async (value: string) => {
    const adding = spawnCli(place, ["secret", "add", "openai-key", "--stdin"], "pipe");
    adding.stdin.write(value);
    adding.stdin.end();

    return { code: await adding.exited, stderr: await new Response(adding.stderr).text() };
  };

  expect(await add("first-fixture-key")).toEqual({ code: 0, stderr: "" });
  expect(await add("second-fixture-key")).toMatchObject({
    code: 1,
    stderr: expect.stringContaining("Replace it with loopy secret set openai-key."),
  });
  expect(await Effect.runPromise(secretStore.values(["openai-key"]))).toEqual({
    "openai-key": "first-fixture-key",
  });

  const listed = await cli(place, "secret", "list");
  expect(listed.code).toBe(0);
  expect(JSON.parse(listed.stdout)).toEqual(["openai-key", "orbit-cookie"]);
});

test("env-file import is atomic, preserves literal values and only replaces on request", async () => {
  const cwd = qualityTestRoot("secret-import");
  const home = join(cwd, "home");
  const keyringDir = join(cwd, "keyring");
  const place = { cwd, home, keyringDir };
  const secretStore = fixtureSecretStore(home, keyringDir);
  const { url, token } = await startTestDaemon({ ...place, secretStore });
  await Effect.runPromise(secretStore.set("API_TOKEN", "initial-fixture-token"));

  const body = {
    entries: [{ name: "UNAUTHORIZED", value: "denied-fixture-value" }],
    replace: false,
  };

  const endpoint = `${url.origin}/api/secrets/import`;
  const post = { method: "POST", body: JSON.stringify(body) };
  expect((await fetch(endpoint, post)).status).toBe(401);
  expect(
    (
      await fetch(endpoint, {
        ...post,
        headers: { Authorization: `Bearer ${token}`, Origin: "https://other.example" },
      })
    ).status,
  ).toBe(403);

  const file = join(cwd, "fixture.env");
  const cookie = "sid=fixture#literal; session=${API_TOKEN}";
  await Bun.write(
    file,
    `# synthetic credentials\r\nexport COOKIE='${cookie}'\r\nAPI_TOKEN=rotated-fixture-token # trailing comment\r\n`,
  );

  const conflict = await cli(place, "secret", "import", "fixture.env");
  expect(conflict.code).toBe(1);
  expect(conflict.stderr).not.toContain("rotated-fixture-token");
  expect(await Effect.runPromise(secretStore.snapshot())).toEqual({
    API_TOKEN: "initial-fixture-token",
  });

  const imported = await cli(place, "secret", "import", "fixture.env", "--replace");
  expect(imported).toMatchObject({ code: 0, stderr: "" });
  expect(imported.stderr).toBe("");
  expect(JSON.parse(imported.stdout)).toEqual({ names: ["COOKIE", "API_TOKEN"] });
  expect(await Effect.runPromise(secretStore.snapshot())).toEqual({
    COOKIE: cookie,
    API_TOKEN: "rotated-fixture-token",
  });

  const status = await cli(place, "secret", "status");
  expect(status.code).toBe(0);
  expect(JSON.parse(status.stdout)).toEqual({
    backend: expect.any(String),
    updatedAt: expect.any(String),
  });

  await Bun.write(file, "FIRST=fixture-first\nSECOND='hidden-fixture-value\n");
  const invalid = await cli(place, "secret", "import", "fixture.env", "--replace");
  expect(invalid.code).toBe(1);
  expect(invalid.stderr).toContain("line 2");
  expect(invalid.stderr).not.toContain("hidden-fixture-value");
  expect(await Effect.runPromise(secretStore.list())).toEqual(["API_TOKEN", "COOKIE"]);

  const removed = await cli(place, "secret", "delete", "API_TOKEN");
  expect(removed.code).toBe(0);
  expect(await Effect.runPromise(secretStore.list())).toEqual(["COOKIE"]);
});
