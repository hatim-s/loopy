import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Graph } from "@loopy/core";
import { Effect } from "effect";
import { makeLocalService, Registry } from "../src/local";
import { saveCompiled } from "../src/local/save-compiled";
import { SecretStore } from "../src/os";
import { compiledBody } from "./fixtures/compiled";
import { qualityTestRoot } from "./fixtures/quality-test-root";
import { fixtureSecretKeyring, fixtureSecretStore } from "./fixtures/secret-store";
import { fixtureStore } from "./fixtures/service-runtime";

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

async function fixture(meta: Pick<Graph["meta"], "mode" | "secrets">) {
  const root = qualityTestRoot("run-admission");
  const home = join(root, "home");
  const project = join(root, "project");
  mkdirSync(project);
  const registry = await run(Registry.make(home));
  await run(saveCompiled(registry, await compiledBody("admit", join(project, "admit.ts"), meta)));
  const store = await fixtureStore(home);
  const secretStore = fixtureSecretStore(home);
  const service = makeLocalService({ store, home, registry, secretStore });

  const refusal = async (workspace: string) => ({
    run: await run(Effect.flip(service.startRun("admit", {}, workspace))),
    schedule: await run(
      Effect.flip(service.putSchedule("admit", { cron: "0 9 * * *" }, workspace)),
    ),
  });

  return { root, home, project, store, secretStore, service, refusal };
}

test("runs and schedules refuse a workspace inside the Loopy home in every mode", async () => {
  for (const mode of ["sandbox", "full"] as const) {
    const f = await fixture({ mode, secrets: [] });

    for (const workspace of [f.home, join(f.home, "logs")]) {
      const { run: started, schedule } = await f.refusal(workspace);

      for (const error of [started, schedule]) {
        expect(error).toMatchObject({ code: "bad_request" });
        expect(error.message).toContain("inside the Loopy home");
        expect(error.message).toContain("--cwd");
      }
    }

    expect(await run(f.store.listSchedules())).toEqual([]);
    expect(await run(f.service.startRun("admit", {}, f.project))).toMatchObject({
      workspace: f.project,
    });
  }
});

test("sandbox runs refuse a workspace that holds the user's home and full runs accept it", async () => {
  const sandbox = await fixture({ mode: "sandbox", secrets: [] });

  for (const workspace of [homedir(), "/"]) {
    const { run: started, schedule } = await sandbox.refusal(workspace);

    for (const error of [started, schedule]) {
      expect(error).toMatchObject({ code: "bad_request" });
      expect(error.message).toContain("holds your home directory");
    }
  }

  const full = await fixture({ mode: "full", secrets: [] });
  expect(await run(full.service.startRun("admit", {}, homedir()))).toMatchObject({
    status: "queued",
  });
});

test("a missing declared secret is refused at admission and names the command to fix it", async () => {
  const f = await fixture({
    mode: "sandbox",
    secrets: [
      { env: "TOKEN", secret: "PILOT_TOKEN" },
      { env: "SAME_TOKEN", secret: "PILOT_TOKEN" },
      "OTHER_TOKEN",
    ],
  });

  await run(f.secretStore.set("OTHER_TOKEN", "stored"));
  const { run: started, schedule } = await f.refusal(f.project);

  for (const error of [started, schedule]) {
    expect(error).toMatchObject({
      code: "bad_request",
      message: "Loopy 'admit' needs secret PILOT_TOKEN. Run loopy secret add PILOT_TOKEN.",
    });
  }

  expect(await run(f.store.listSchedules())).toEqual([]);
  await run(f.secretStore.set("PILOT_TOKEN", "stored"));
  expect(await run(f.service.startRun("admit", {}, f.project))).toMatchObject({
    status: "queued",
  });
});

test("an unavailable keyring fails admission with the keyring error instead of queuing", async () => {
  const f = await fixture({ mode: "sandbox", secrets: ["PILOT_TOKEN"] });
  await run(f.secretStore.set("PILOT_TOKEN", "stored"));

  const locked = new SecretStore(f.home, {
    ...fixtureSecretKeyring(join(f.root, "fixture-secret-keyring")),
    async get() {
      throw new Error("keyring is locked");
    },
  });

  const service = makeLocalService({ store: f.store, home: f.home, secretStore: locked });
  const error = await run(Effect.flip(service.startRun("admit", {}, f.project)));

  expect(error).toMatchObject({ code: "internal" });
  expect(error.message).toContain("could not access its encryption key");
});
