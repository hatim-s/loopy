import { expect, test } from "bun:test";
import { readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { Registry } from "../src/local/registry";
import { saveCompiled } from "../src/local/save-compiled";
import { compiledBody } from "./fixtures/compiled";
import { qualityTestRoot } from "./fixtures/quality-test-root";

function fixture() {
  const root = qualityTestRoot("save-compiled");
  const registry = Effect.runSync(Registry.make(join(root, "home")));

  return { root, registry };
}

test("save validates before publication and pins a private historical graph", async () => {
  const { root, registry } = fixture();
  const body = await compiledBody("saved", join(root, "saved.ts"));
  const saved = await Effect.runPromise(saveCompiled(registry, body));
  expect(saved.revision).toBe(body.revision);
  expect(statSync(registry.graphPath(body.revision)).mode & 0o777).toBe(0o600);
  const historical = readFileSync(registry.graphPath(body.revision), "utf8");
  const invalid = { ...body, revision: "a".repeat(64) };
  const error = await Effect.runPromise(Effect.flip(saveCompiled(registry, invalid)));
  expect(error._tag).toBe("ArtifactValidationError");
  expect(Effect.runSync(registry.get("saved"))?.revision).toBe(body.revision);
  expect(readFileSync(registry.graphPath(body.revision), "utf8")).toBe(historical);
  expect(await Effect.runPromise(registry.get("absent"))).toBeNull();
});

test("publication failure leaves the previous registry identity intact", async () => {
  const { root, registry } = fixture();
  const source = join(root, "saved.ts");
  const first = await compiledBody("saved", source);
  await Effect.runPromise(saveCompiled(registry, first));
  const before = readFileSync(join(registry.globalDirectory, "saved.json"), "utf8");
  const changed = await compiledBody("saved", source, { description: "changed" });
  rmSync(join(registry.home, "graphs"), { recursive: true });
  writeFileSync(join(registry.home, "graphs"), "not a directory");
  expect(await Effect.runPromise(Effect.flip(saveCompiled(registry, changed)))).toMatchObject({
    _tag: "RegistryError",
    operation: "store compiled artifacts",
  });
  expect(readFileSync(join(registry.globalDirectory, "saved.json"), "utf8")).toBe(before);
});

test("a same-size edit to a saved slug fails validation even after a cached read", async () => {
  const { root, registry } = fixture();
  const body = await compiledBody("saved", join(root, "saved.ts"));
  const entry = await Effect.runPromise(saveCompiled(registry, body));
  const file = join(registry.globalDirectory, "saved.json");
  writeFileSync(file, JSON.stringify(entry));
  utimesSync(file, 0, 0);
  expect(Effect.runSync(registry.get("saved"))).toEqual(entry);
  expect(Effect.runSync(registry.listSummaries())).toHaveLength(1);
  writeFileSync(file, JSON.stringify({ ...entry, slug: "../xx" }));
  await expect(Effect.runPromise(registry.get("saved"))).rejects.toMatchObject({
    _tag: "RegistryError",
  });
  await expect(Effect.runPromise(registry.listSummaries())).rejects.toMatchObject({
    _tag: "RegistryError",
    operation: "list definitions",
  });
});
