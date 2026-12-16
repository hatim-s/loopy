import { expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { SECRETS_LOCK_FILE, SecretStore, secretRedactor } from "../src/os";
import { qualityTestRoot } from "./fixtures/quality-test-root";
import { fixtureSecretKeyring, fixtureSecretStore } from "./fixtures/secret-store";

const run = Effect.runPromise;

function setup() {
  const directory = qualityTestRoot("secrets");

  const home = join(directory, "home");
  const keyring = join(directory, "fixture-secret-keyring");

  return { directory, home, keyring, store: fixtureSecretStore(home, keyring) };
}

test("private CRUD preserves other secrets and lists names only", async () => {
  const { home, keyring, store } = setup();
  expect(await run(store.list())).toEqual([]);
  expect(await run(store.status())).toEqual({ backend: "fixture-keyring", updatedAt: null });
  await run(store.set("orbit-cookie", "private-cookie"));
  await run(store.set("other", "other-value"));
  await run(store.set("orbit-cookie", "rotated-cookie"));

  const initial = readFileSync(store.file, "utf8");
  await run(store.set("orbit-cookie", "rotated-cookie"));

  const encrypted = readFileSync(store.file, "utf8");
  expect(encrypted).not.toBe(initial);
  expect(encrypted).not.toMatch(/orbit-cookie|rotated-cookie|other-value/);
  const reopened = fixtureSecretStore(home, keyring);
  expect(await run(reopened.values(["orbit-cookie"]))).toEqual({
    "orbit-cookie": "rotated-cookie",
  });
  expect(await run(store.list())).toEqual(["orbit-cookie", "other"]);
  expect(await run(store.status())).toEqual({
    backend: "fixture-keyring",
    updatedAt: statSync(store.file).mtime.toISOString(),
  });
  expect(statSync(store.directory).mode & 0o777).toBe(0o700);
  expect(statSync(store.file).mode & 0o777).toBe(0o600);
  await run(store.remove("orbit-cookie"));
  expect(await run(store.values(["other"]))).toEqual({ other: "other-value" });
  expect(await run(Effect.flip(store.values(["orbit-cookie"])))).toMatchObject({
    _tag: "SecretError",
    cause: expect.objectContaining({ message: expect.stringContaining("No stored secret") }),
  });
});

test("migrates a plaintext store in place only after the key is readable", async () => {
  const { store, home, keyring } = setup();
  const legacy = '{"API_KEY":"synthetic-api-key","COOKIE":"a=b; c=d","MESSAGE":"first\\nsecond"}';
  mkdirSync(home);
  writeFileSync(store.file, legacy);

  const localKeyring = fixtureSecretKeyring(keyring);

  const unavailable = new SecretStore(home, {
    ...localKeyring,
    async get() {
      throw new Error("private backend detail");
    },
  });

  expect(await run(unavailable.snapshot({ repairPermissions: false }))).toEqual(JSON.parse(legacy));
  const error = await run(Effect.flip(unavailable.list()));
  expect(error.reason).toBe("unavailable");
  expect(error.message).not.toContain("private backend detail");
  expect(readFileSync(store.file, "utf8")).toBe(legacy);

  const cannotVerify = new SecretStore(home, { ...localKeyring, get: async () => null });
  expect((await run(Effect.flip(cannotVerify.list()))).reason).toBe("unavailable");
  expect(readFileSync(store.file, "utf8")).toBe(legacy);

  expect(await run(store.values(["API_KEY", "COOKIE", "MESSAGE"]))).toEqual(JSON.parse(legacy));
  expect(readFileSync(store.file, "utf8")).not.toContain("synthetic-api-key");
  expect(readdirSync(home).sort()).toEqual([SECRETS_LOCK_FILE, "secrets.json"]);
  expect(readdirSync(keyring)).toHaveLength(1);
});

test("malformed UTF-8 stops a legacy migration before the keyring or file changes", async () => {
  const { home, keyring, store } = setup();
  mkdirSync(home, { mode: 0o700 });

  const original = Buffer.concat([
    Buffer.from('{"cookie":"private-'),
    Buffer.from([0xff]),
    Buffer.from('"}'),
  ]);

  writeFileSync(store.file, original, { mode: 0o600 });

  for (const attempt of [store.list(), store.set("fresh", "value")]) {
    const failure = await run(Effect.flip(attempt));
    expect(failure).toMatchObject({ _tag: "SecretError" });
    expect(String(failure.cause)).toContain("UTF-8");
    expect(String(failure.cause)).not.toContain("private-");
    expect(readFileSync(store.file)).toEqual(original);
  }

  expect(existsSync(keyring)).toBe(false);
});

test("a damaged vault or missing key cannot be overwritten", async () => {
  const { keyring, store } = setup();
  await run(store.set("TEST_TOKEN", "synthetic-token"));
  const original = readFileSync(store.file, "utf8");
  const damaged = original.replace(/"tag":"[^"]+"/, `"tag":"${"A".repeat(22)}"`);
  expect(damaged).not.toBe(original);
  writeFileSync(store.file, damaged);
  const authentication = await run(Effect.flip(store.set("NEW", "synthetic-new")));
  expect(authentication.message).toContain("failed authentication");
  expect(readFileSync(store.file, "utf8")).toBe(damaged);

  writeFileSync(store.file, original);
  rmSync(keyring, { recursive: true });

  for (const operation of [
    store.list(),
    store.set("NEW", "synthetic-new"),
    store.remove("TEST_TOKEN"),
  ]) {
    const error = await run(Effect.flip(operation));
    expect(error).toMatchObject({ reason: "unavailable" });
    expect(error.message).toContain("encryption key is missing");
  }

  expect(readFileSync(store.file, "utf8")).toBe(original);
  expect(() => readdirSync(keyring)).toThrow();
});

test("bulk import adds all entries or leaves the original vault intact", async () => {
  const { store } = setup();
  await run(store.set("one", "old-value"));
  const initial = readFileSync(store.file, "utf8");

  const entries = [
    { name: "two", value: "second-value" },
    { name: "one", value: "new-value" },
  ];

  const rejected = await run(Effect.flip(store.import(entries, { replace: false })));
  expect(rejected.reason).toBe("conflict");
  expect(readFileSync(store.file, "utf8")).toBe(initial);
  expect(await run(store.list())).toEqual(["one"]);
  await run(store.import(entries, { replace: true }));
  expect(await run(store.snapshot())).toEqual({ one: "new-value", two: "second-value" });
});

test("repairs permissive permissions before reading", async () => {
  const { store } = setup();
  await run(store.set("one", "value"));
  chmodSync(store.directory, 0o755);
  chmodSync(store.file, 0o644);
  expect(await run(store.values(["one"]))).toEqual({ one: "value" });
  expect(statSync(store.directory).mode & 0o777).toBe(0o700);
  expect(statSync(store.file).mode & 0o777).toBe(0o600);
});

test("refuses symlink directories, symlink files, and hard links", async () => {
  const { directory, store } = setup();
  const target = join(directory, "target");
  mkdirSync(target);
  symlinkSync(target, store.directory);
  expect(await run(Effect.flip(store.set("one", "value")))).toMatchObject({
    _tag: "SecretError",
    cause: expect.objectContaining({ message: expect.stringContaining("real directory") }),
  });
  rmSync(store.directory);
  mkdirSync(store.directory);
  const original = join(directory, "original.json");
  writeFileSync(original, '{"one":"private-value"}');
  symlinkSync(original, store.file);
  expect(await run(Effect.flip(store.values(["one"])))).toMatchObject({
    _tag: "SecretError",
    cause: expect.objectContaining({ message: expect.stringContaining("Cannot open") }),
  });
  rmSync(store.file);
  linkSync(original, store.file);
  expect(await run(Effect.flip(store.values(["one"])))).toMatchObject({
    _tag: "SecretError",
    cause: expect.objectContaining({ message: expect.stringContaining("hard links") }),
  });
  expect(readFileSync(original, "utf8")).toContain("private-value");
});

test("first writer holds the store lock while waiting on the keyring", async () => {
  const { home, keyring, store } = setup();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const localKeyring = fixtureSecretKeyring(keyring);

  const first = new SecretStore(home, {
    ...localKeyring,
    async get(id) {
      entered.resolve();
      await release.promise;

      return localKeyring.get(id);
    },
  });

  const write = run(first.set("one", "value"));
  await entered.promise;

  try {
    expect(await run(Effect.flip(store.set("two", "value")))).toMatchObject({
      _tag: "SecretError",
      cause: expect.objectContaining({ message: expect.stringContaining("Another secret update") }),
    });
  } finally {
    release.resolve();
    await write;
  }

  expect(await run(store.list())).toEqual(["one"]);
  await run(store.set("two", "value"));
  expect(await run(store.list())).toEqual(["one", "two"]);
});

test("malformed stores and invalid values never echo secret contents", async () => {
  const { store } = setup();
  await run(store.set("one", "value"));
  writeFileSync(store.file, '{"one":"sensitive-marker" BROKEN}');
  expect(await run(Effect.flip(store.snapshot()))).toMatchObject({
    _tag: "SecretError",
    cause: expect.objectContaining({
      message: expect.stringContaining("The secret store contains invalid JSON."),
    }),
  });
  expect(await run(Effect.flip(store.set("../bad", "value")))).toMatchObject({
    _tag: "SecretError",
    cause: expect.objectContaining({ message: expect.stringContaining("Secret names") }),
  });
  expect(await run(Effect.flip(store.set("one", "\0sensitive-marker")))).toMatchObject({
    _tag: "SecretError",
    cause: expect.objectContaining({ message: expect.stringContaining("no NUL") }),
  });
});

test("an entry with an invalid name fails reads and writes and keeps the file intact", async () => {
  const { store } = setup();
  await run(store.set("ok", "other-marker"));
  const stored = '{"TOKEN ":"sensitive-marker","ok":"other-marker"}';
  writeFileSync(store.file, stored);

  for (const attempt of [store.list(), store.set("fresh", "value"), store.remove("ok")]) {
    const failure = await run(Effect.flip(attempt));
    expect(failure).toMatchObject({ _tag: "SecretError" });
    expect(String(failure.cause)).not.toContain("sensitive-marker");
  }

  expect(readFileSync(store.file, "utf8")).toBe(stored);
});

test("redaction handles overlapping values, regex punctuation and truncated secrets", () => {
  expect(secretRedactor(["abc", "abcdef", "a.b?"])("abcdef abc a.b?")).toBe(
    "[redacted] [redacted] [redacted]",
  );
  expect(secretRedactor(["abcdef"])("prefix abc", true)).toBe("prefix [redacted]");
});
