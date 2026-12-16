import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { decodeBoundary, nodeIdSchema } from "@loopy/contract";
import { StorageError } from "@loopy/core";
import { Cause, Deferred, Effect, Exit, Fiber } from "effect";
import { Registry } from "../src/local/registry";
import { makeLocalService } from "../src/local/service";
import { makeService, ServiceError } from "../src/service";
import { makeSqliteRunStore } from "../src/store";
import { compiledBody } from "./fixtures/compiled";
import { serveHttp } from "./fixtures/http-server";
import { qualityTestRoot } from "./fixtures/quality-test-root";
import { fixtureSecretStore } from "./fixtures/secret-store";
import { runScoped } from "./fixtures/test-scope";

async function fixture(options: { concurrency?: number } = {}) {
  const root = qualityTestRoot("services-effect");
  const home = join(root, "home");
  await mkdir(home);
  const source = join(root, "workflow.ts");
  await writeFile(source, "export default null;");
  const registry = await Effect.runPromise(Registry.make(home));
  const store = await runScoped(makeSqliteRunStore(join(home, "runs.sqlite")));

  const body = await compiledBody("workflow", source);
  await Effect.runPromise(registry.save(body));

  const service = makeLocalService({ store, home, secretStore: fixtureSecretStore(home) });
  const { request, causes } = serveHttp({ service, store, cwd: root, ...options });

  return { root, home, store, service, request, causes };
}

test("HTTP preserves input rejection, durable queued admission and terminal cancellation guards", async () => {
  const f = await fixture();

  const bad = await f.request("/loopies/workflow/runs", {
    method: "POST",
    body: JSON.stringify({ input: {}, unexpected: true }),
  });

  expect(bad.status).toBe(400);
  expect(
    await Effect.runPromise(f.store.queryRuns({ limit: 200, now: new Date().toISOString() })),
  ).toEqual([]);
  const run = await Effect.runPromise(f.service.startRun("workflow", {}, f.root));
  expect(run.status).toBe("queued");
  await Effect.runPromise(f.store.claim(run.id, "fixture-owner"));
  const at = "2026-10-17T00:00:00.000Z";
  await Effect.runPromise(
    f.store.apply({
      runId: run.id,
      token: "fixture-owner",
      effects: [{ kind: "finish_run", outcome: { status: "succeeded", output: null }, at }],
    }),
  );
  await Effect.runPromise(f.store.release(run.id, "fixture-owner"));
  const cancelled = await Effect.runPromiseExit(f.service.cancelRun(run.id));
  expect(Exit.isFailure(cancelled)).toBe(true);
  expect((await f.request(`/runs/${run.id}`)).status).toBe(200);
  expect((await f.request("/runs/missing")).status).toBe(404);
});

test("a storage outage stays internal and its cause never appears in the HTTP failure body", async () => {
  const f = await fixture();
  f.store.getRun = () =>
    Effect.fail(
      new StorageError({
        operation: "read",
        reason: "unavailable",
        cause: new Error("private-password"),
      }),
    );
  const response = await f.request("/runs/missing/payload");
  expect(response.status).toBe(500);
  expect(await response.text()).not.toContain("private-password");
});

test("hook routes resolve once and SSE refuses a cursor inside a commit", async () => {
  const f = await fixture();
  const run = await Effect.runPromise(f.service.startRun("workflow", {}, f.root));
  const at = "2026-10-17T00:00:00.000Z";
  await Effect.runPromise(f.store.claim(run.id, "fixture-owner"));
  const key = { runId: run.id, nodeId: decodeBoundary(nodeIdSchema)("0:hook"), scope: [] };
  await Effect.runPromise(
    f.store.apply({
      runId: run.id,
      token: "fixture-owner",
      effects: [
        {
          kind: "write_node_run",
          nodeRun: {
            key,
            attempt: 1,
            maxAttempts: 1,
            startedAt: at,
            status: "waiting",
            wakeAt: null,
            receipt: "none",
          },
        },
        {
          kind: "register_wait",
          executionKey: key,
          name: "approval",
          payload: { kind: "record", fields: { ok: "boolean" } },
          at,
        },
        { kind: "suspend_run", wakeAt: null },
      ],
    }),
  );
  const events = await Effect.runPromise(f.store.events(0, 100));
  const last = events.at(-1)!;
  const txn = events.filter((event) => event.txn === last.txn);
  expect(txn.length).toBeGreaterThan(1);
  const cursor = await Effect.runPromise(f.service.cursor());
  expect((await f.request(`/events?after=${txn[0]!.sequence}&epoch=${cursor.epoch}`)).status).toBe(
    410,
  );
  await Effect.runPromise(f.store.release(run.id, "fixture-owner"));
  const wait = (await Effect.runPromise(f.store.getWaits(run.id)))[0]!;

  const resolve = (route: string, ok: boolean | string) =>
    f.request(route, { method: "POST", body: JSON.stringify({ payload: { ok } }) });

  const stored = async () =>
    (await Effect.runPromise(f.store.getWaits(run.id))).find((hook) => hook.token === wait.token);

  expect((await resolve(`/runs/${run.id}/hooks/approval`, "invalid")).status).toBe(400);
  expect((await resolve(`/hooks/${wait.token}`, "invalid")).status).toBe(400);
  expect((await stored())?.resolvedAt).toBeUndefined();
  const started = Date.now();
  expect((await resolve(`/hooks/${wait.token}`, true)).status).toBe(200);
  expect(Date.parse((await stored())?.resolvedAt ?? "")).toBeGreaterThanOrEqual(started);
  expect((await resolve(`/hooks/${wait.token}`, false)).status).toBe(404);
  expect((await resolve(`/runs/${run.id}/hooks/approval`, false)).status).toBe(404);
});

test("successful cancellation commits and releases ownership", async () => {
  const f = await fixture();
  const run = await Effect.runPromise(f.service.startRun("workflow", {}, f.root));
  const response = await f.request(`/runs/${run.id}/cancel`, { method: "POST" });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ status: "cancelled", owner: null });
  expect(await Effect.runPromise(f.store.getRun(run.id))).toMatchObject({ status: "cancelled" });
  expect((await Effect.runPromise(f.store.getRun(run.id)))?.owner).toBeUndefined();
  expect((await f.request(`/runs/${run.id}/cancel`, { method: "POST" })).status).toBe(409);
});

for (const failApply of [false, true]) {
  test(`cancellation retains release failure with apply failure ${failApply}`, async () => {
    const f = await fixture();
    const run = await Effect.runPromise(f.service.startRun("workflow", {}, f.root));

    const releaseError = new StorageError({
      operation: "release",
      reason: "unavailable",
      cause: new Error("private release"),
    });

    const applyError = new StorageError({
      operation: "apply",
      reason: "unavailable",
      cause: new Error("private apply"),
    });

    f.store.release = () => Effect.fail(releaseError);

    if (failApply) {
      f.store.apply = () => Effect.fail(applyError);
    }

    const response = await f.request(`/runs/${run.id}/cancel`, { method: "POST" });
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("private");
    expect(f.causes).toHaveLength(1);
    const failures = f.causes[0]!.reasons.filter(Cause.isFailReason).map((reason) => reason.error);
    const released = { _tag: "LeaseReleaseFailed", runId: run.id, cause: releaseError };
    expect(failures).toMatchObject(failApply ? [applyError, released] : [released]);
  });
}

test("interruption after claim releases once after use stops and never persists cancellation", async () => {
  const f = await fixture();
  const run = await Effect.runPromise(f.service.startRun("workflow", {}, f.root));
  let stopped = false;
  let releases = 0;
  const release = f.store.release.bind(f.store);
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        f.store.apply = () =>
          Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.ensuring(
              Effect.sync(() => {
                stopped = true;
              }),
            ),
          );
        f.store.release = (id, token) =>
          Effect.sync(() => {
            expect(stopped).toBe(true);
            releases++;
          }).pipe(Effect.andThen(release(id, token)));
        const fiber = yield* Effect.forkChild(f.service.cancelRun(run.id));
        yield* Deferred.await(entered);
        yield* Fiber.interrupt(fiber);
      }),
    ),
  );
  expect(releases).toBe(1);
  const persisted = await Effect.runPromise(f.store.getRun(run.id));
  expect(persisted?.status).not.toBe("cancelled");
  expect(persisted?.owner).toBeUndefined();
});

test("response contract defects report full Causes once and remain private", async () => {
  const f = await fixture({ concurrency: NaN });
  const response = await f.request("/daemon");
  expect(response.status).toBe(500);
  expect(f.causes).toHaveLength(1);
  expect(Cause.hasDies(f.causes[0]!)).toBe(true);
  expect(await response.text()).not.toContain("NaN");

  const secret = await f.request("/secrets/bad%20name", {
    method: "PUT",
    body: JSON.stringify({ value: "private-value" }),
  });

  expect(secret.status).toBe(400);
  const body = await secret.text();
  expect(body).not.toContain("private-value");
  expect(body).not.toContain(f.home);
});

test("an unfinished execution rejects cancellation before ownership changes", async () => {
  const f = await fixture();
  const run = await Effect.runPromise(f.service.startRun("workflow", {}, f.root));
  await Effect.runPromise(f.store.claim(run.id, "worker"));
  await Effect.runPromise(
    f.store.apply({
      runId: run.id,
      token: "worker",
      effects: [
        {
          kind: "write_node_run",
          nodeRun: {
            key: { runId: run.id, nodeId: decodeBoundary(nodeIdSchema)("0:work"), scope: [] },
            status: "running",
            attempt: 1,
            maxAttempts: 1,
            startedAt: "2026-10-17T00:00:00.000Z",
            receipt: "started",
          },
        },
      ],
    }),
  );
  await Effect.runPromise(f.store.release(run.id, "worker"));
  const before = await Effect.runPromise(f.store.dashboardSnapshot(run.id));
  await expect(Effect.runPromise(f.service.cancelRun(run.id))).rejects.toMatchObject({
    code: "not_claimable",
    message: "This run has an unfinished execution. Resume it before cancelling.",
  });
  expect(await Effect.runPromise(f.store.dashboardSnapshot(run.id))).toEqual(before);
});

test("service and HTTP secret lists retain the store receiver and expose names only", async () => {
  const f = await fixture();
  expect(await Effect.runPromise(f.service.listSecrets())).toEqual([]);
  const empty = await f.request("/secrets");
  expect(empty.status).toBe(200);
  expect(await empty.json()).toEqual([]);

  const saved = await f.request("/secrets/TOKEN", {
    method: "PUT",
    body: JSON.stringify({ value: "private-value" }),
  });

  expect(saved.status).toBe(200);
  expect(await Effect.runPromise(f.service.listSecrets())).toEqual(["TOKEN"]);
  const listed = await f.request("/secrets");
  expect(listed.status).toBe(200);
  expect(await listed.json()).toEqual(["TOKEN"]);

  const malformed = await f.request("/secrets/import", {
    method: "POST",
    body: JSON.stringify({
      entries: [
        { name: "VALID", value: "private-first" },
        { name: "INVALID", value: "private-second\0" },
      ],
      replace: false,
    }),
  });

  expect(malformed.status).toBe(400);
  expect(malformed.headers.get("Cache-Control")).toBe("no-store");
  expect(await malformed.text()).not.toContain("private-");

  const invalidUtf8 = await f.request("/secrets/INVALID", {
    method: "PUT",
    body: Buffer.concat([Buffer.from('{"value":"'), Buffer.from([0xff]), Buffer.from('"}')]),
  });

  expect(invalidUtf8.status).toBe(400);
  expect(await Effect.runPromise(f.service.listSecrets())).toEqual(["TOKEN"]);
  expect(f.causes).toEqual([]);
});

test("typed unsupported secret and type-generation operations preserve HTTP501", async () => {
  const f = await fixture();

  const unsupported = () =>
    Effect.fail(new ServiceError("not_yet", "This host does not support this operation."));

  const service = makeService({
    store: f.store,
    registry: () => Effect.die("unused registry"),
    canonicalWorkspace: () => Effect.die("unused workspace"),
    runWorkspace: () => Effect.die("unused workspace"),
    secrets: {
      list: unsupported,
      status: unsupported,
      set: unsupported,
      import: unsupported,
      remove: unsupported,
    },
    generateTypes: unsupported,
  });

  const { request } = serveHttp({ service, store: f.store, cwd: f.root });

  for (const [path, method, body] of [
    ["/secrets", "GET", undefined],
    ["/secrets/status", "GET", undefined],
    ["/secrets/TOKEN", "PUT", { value: "private-value" }],
    [
      "/secrets/import",
      "POST",
      { entries: [{ name: "TOKEN", value: "private-value" }], replace: false },
    ],
    ["/secrets/TOKEN", "DELETE", undefined],
    ["/types", "POST", { binary: "fixture-tool", path: [], name: null }],
  ] as const) {
    const response = await request(path, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
    });

    expect(response.status).toBe(501);
    expect(await response.json()).toEqual({
      error: { code: "not_yet", message: "This host does not support this operation." },
    });
  }
});
