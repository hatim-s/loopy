import { expect, test } from "bun:test";
import {
  canResumeRun,
  decodeBoundary,
  decodeEventBatch,
  definitionSummary,
  graphView,
  type Json,
  LOCAL_MAX_REQUEST_BYTES,
  nodeIdSchema,
  routes,
  type SavedLoopy,
  type SourceArtifact,
  splitSseFrames,
} from "@loopy/contract";
import { Effect } from "effect";
import { newRun } from "../../core/_tests_/fixtures/run";
import {
  type ArtifactRegistry,
  apiRoutes,
  dispatch,
  eventStream,
  makeService,
  RegistryError,
  ServiceError,
} from "../src/service";
import { BunSqlDriver } from "../src/store/bun-driver";
import { SqlRunStore } from "../src/store/portable";
import { runAt } from "./fixtures/clock";
import { compiledBody } from "./fixtures/compiled";
import { onCleanup } from "./fixtures/test-scope";
import { bounded } from "./fixtures/wait";

const now = Date.parse("2026-10-22T00:00:00.000Z");

function unsupported() {
  return Effect.fail(new ServiceError("not_yet", "This operation is unavailable on this host."));
}

function fixture(isAlive = () => false) {
  const driver = new BunSqlDriver(":memory:");
  onCleanup(() => driver.close());

  const store = new SqlRunStore(driver, {
    owner: { identity: { pid: 0, host: "portable" }, isAlive },
  });

  const entries = new Map<string, SavedLoopy>();
  const graphs = new Map<string, SavedLoopy["graph"]>();
  const sources = new Map<string, SourceArtifact>();

  const registry: ArtifactRegistry = {
    listSummaries: () => Effect.sync(() => [...entries.values()].map(definitionSummary)),
    get: (slug) => Effect.sync(() => entries.get(slug) ?? null),
    revisionGraph: (hash) =>
      Effect.suspend(() => {
        const graph = graphs.get(hash);

        if (!graph) {
          return Effect.fail(
            new RegistryError({ operation: "read graph", cause: "Graph revision is missing." }),
          );
        }

        return Effect.succeed(graph);
      }),
    revisionSource: (slug, hash) =>
      Effect.sync(
        () =>
          sources.get(`${slug}:${hash}`) ?? {
            version: 1,
            status: "unavailable",
            revision: hash,
            reason: "not_captured",
          },
      ),
    save: (body) =>
      Effect.sync(() => {
        const { graph } = body;
        entries.set(graph.name, {
          version: 3,
          slug: graph.name,
          graph,
          revision: body.revision,
          bundles: [],
          source: body.source.path,
          savedAt: new Date(now).toISOString(),
        });
        graphs.set(body.revision, graph);

        if (body.sourceArtifact) {
          sources.set(`${graph.name}:${body.revision}`, body.sourceArtifact);
        }
      }),
  };

  const service = makeService({
    store,
    registry: () => Effect.succeed(registry),
    canonicalWorkspace: (workspace) =>
      Effect.succeed(workspace === "alias" ? "portable-workspace" : workspace),
    runWorkspace: (workspace) =>
      Effect.succeed(workspace === "alias" ? "portable-workspace" : workspace),
    secrets: {
      list: unsupported,
      status: unsupported,
      set: unsupported,
      import: unsupported,
      remove: unsupported,
    },
    generateTypes: unsupported,
  });

  return { store, service };
}

test("portable service validates input and pins graph/source revisions through async artifacts", async () => {
  const { service, store } = fixture();

  const first = await compiledBody("portable", "/virtual/portable.ts", {
    input: { name: "string" },
  });

  first.sourceArtifact = {
    version: 1,
    status: "available",
    revision: first.revision,
    files: [{ id: "file-1", path: "portable.ts", content: "original source" }],
    ranges: [],
  };
  await Effect.runPromise(service.putLoopy("portable", first));
  await expect(
    Effect.runPromise(service.startRun("portable", {}, "portable-workspace")),
  ).rejects.toMatchObject({
    code: "bad_request",
  });
  expect(
    await Effect.runPromise(store.queryRuns({ limit: 200, now: new Date(now).toISOString() })),
  ).toEqual([]);

  const run = await Effect.runPromise(
    service.startRun("portable", { name: "Hatim" }, "portable-workspace"),
  );

  expect(await Effect.runPromise(store.getRun(run.id))).toMatchObject({
    workspace: "portable-workspace",
    revision: first.revision,
  });

  const second = await compiledBody("portable", "/virtual/portable.ts", {
    description: "Updated definition",
  });

  second.sourceArtifact = {
    version: 1,
    status: "available",
    revision: second.revision,
    files: [{ id: "file-1", path: "portable.ts", content: "updated source" }],
    ranges: [],
  };
  await Effect.runPromise(service.putLoopy("portable", second));
  expect(await Effect.runPromise(service.graph("portable"))).toEqual({
    revision: second.revision,
    graph: graphView(second.graph),
  });
  expect(await Effect.runPromise(service.runGraph(run.id))).toEqual({
    revision: first.revision,
    graph: graphView(first.graph),
  });
  expect(await Effect.runPromise(service.runSource(run.id))).toEqual(first.sourceArtifact);
  expect(await Effect.runPromise(service.loopySource("portable"))).toEqual(second.sourceArtifact);
  expect(await Effect.runPromise(service.listLoopies("portable-workspace"))).toMatchObject([
    { slug: "portable", description: "Updated definition", counts: { queued: 1 } },
  ]);
});

test("portable schedules use canonical workspace identity", async () => {
  const { service } = fixture();

  const body = await compiledBody("portable", "/virtual/portable.ts", {
    schedule: { cron: "0 * * * *", tz: "UTC" },
  });

  await Effect.runPromise(service.putLoopy("portable", body));
  expect(await Effect.runPromise(service.putSchedule("portable", {}, "alias"))).toMatchObject({
    workspace: "portable-workspace",
  });
  expect(await Effect.runPromise(service.listSchedules("alias"))).toHaveLength(1);
  expect(
    await Effect.runPromise(service.setScheduleEnabled("portable", false, "alias")),
  ).toMatchObject({
    enabled: false,
  });
  await Effect.runPromise(service.deleteSchedule("portable", "alias"));
  expect(await Effect.runPromise(service.listSchedules("alias"))).toEqual([]);
});

test("portable routes use explicit daemon identity", async () => {
  const { service, store } = fixture();

  const table = apiRoutes({
    service,
    store,
    cwd: "portable-workspace",
    daemon: {
      pid: 0,
      version: "0.0.0-test",
      startedAt: new Date(now).toISOString(),
      concurrency: 4,
    },
    maxBodyBytes: LOCAL_MAX_REQUEST_BYTES,
  });

  const daemonRequest = new Request("https://loopy.example/api/daemon");
  const daemon = await dispatch(table, daemonRequest, new URL(daemonRequest.url));
  expect(decodeBoundary(routes.daemon.response)(await daemon.json())).toMatchObject({
    pid: 0,
    running: 0,
  });

  for (const [method, suffix, body] of [
    ["POST", "runs", { input: {} }],
    ["GET", "graph", undefined],
    ["GET", "source", undefined],
    ["PUT", "schedule", { cron: "* * * * *" }],
    ["POST", "schedule/enabled", { enabled: true }],
    ["DELETE", "schedule", undefined],
  ] as const) {
    const request = new Request(`https://loopy.example/api/loopies/absent/${suffix}`, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
    });

    const response = await dispatch(table, request, new URL(request.url));
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      error: {
        code: "not_found",
        message: "No saved loopy 'absent'. Use loopy save <file.ts> first.",
      },
    });
  }

  expect(
    await Effect.runPromise(store.queryRuns({ limit: 200, now: new Date(now).toISOString() })),
  ).toEqual([]);
  expect(await Effect.runPromise(store.listSchedules())).toEqual([]);
});

test("run views call an owner stale only when the store would let a resume claim the run", async () => {
  for (const alive of [true, false]) {
    const { service, store } = fixture(() => alive);
    let clock = now;
    const at = runAt(() => clock);
    await at(store.createRun({ ...newRun(), id: "owned" }));
    await at(store.claim("owned", "first"));
    clock += store.leaseMs + 1;
    const view = (await at(service.runSnapshot("owned"))).run;

    expect(view.ownerStale).toBe(!alive);
    expect(canResumeRun(view)).toBe(!alive);
    expect((await at(Effect.exit(store.claim("owned", "second"))))._tag).toBe(
      alive ? "Failure" : "Success",
    );
  }
});

async function seededTransaction() {
  const { store, service } = fixture();
  const { id: runId, createdAt: at } = newRun();
  const key = { runId, nodeId: decodeBoundary(nodeIdSchema)("first"), scope: [] };
  await Effect.runPromise(store.createRun(newRun()));
  await Effect.runPromise(store.claim(runId, "owner"));
  const before = await Effect.runPromise(store.eventCursor());

  const node = {
    key,
    attempt: 1,
    maxAttempts: 1,
    startedAt: at,
    receipt: "none",
    status: "running",
  } as const;

  await Effect.runPromise(
    store.apply({
      runId,
      token: "owner",
      effects: [
        { kind: "write_node_run", nodeRun: node },
        {
          kind: "write_log",
          executionKey: key,
          attempt: 1,
          log: { message: "first", data: "data" },
          at,
        },
        {
          kind: "write_node_run",
          nodeRun: { ...node, status: "succeeded", output: "🔥".repeat(100), endedAt: at },
        },
      ],
    }),
  );

  const { cursor } = await Effect.runPromise(store.eventCursor());

  return { store, service, runId, cursor, after: before.cursor, epoch: before.epoch };
}

test("filtered replay acknowledges the whole commit and live status skips other runs", async () => {
  const { store, service, runId, after, epoch, cursor } = await seededTransaction();
  const abort = new AbortController();
  onCleanup(() => abort.abort());

  const open = async (watch?: "logs" | "status" | "dashboard") => {
    const response = await Effect.runPromise(
      eventStream(store, service, { after, epoch, runId, watch }, abort.signal),
    );

    const reader = response.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(": connected\n\n");

    return reader;
  };

  const read = async (reader: ReadableStreamDefaultReader<Uint8Array>) => {
    const chunk = await bounded(reader.read(), "SSE transaction", 2000);
    const [frame] = splitSseFrames(new TextDecoder().decode(chunk.value)).frames;
    expect(frame).toBeDefined();

    return { id: Number(frame!.id), events: decodeEventBatch(frame!.data) };
  };

  const full = await read(await open());
  expect(full.events.map((item) => item.entity)).toEqual(["node", "log", "node"]);
  expect(full.events[1]?.record).toMatchObject({ message: "first", data: "data" });

  const logs = await read(await open("logs"));
  expect(logs).toEqual({
    id: cursor,
    events: full.events.filter((event) => event.entity === "log"),
  });
  expect(logs.events[0]?.sequence).toBeLessThan(cursor);

  const dashboard = await read(await open("dashboard"));
  expect(dashboard.events[1]?.record).not.toHaveProperty("data");
  expect(full.events[2]?.record).toMatchObject({ output: "🔥".repeat(100) });
  expect(dashboard.events[2]).toMatchObject({
    truncatedOutputBytes: 402,
    record: { output: null },
  });

  const live = await open("status");
  onCleanup(store.subscribe((events) => events.pop()));
  await Effect.runPromise(store.createRun({ ...newRun(), id: "other" }));
  await Effect.runPromise(
    store.apply({
      runId,
      token: "owner",
      effects: [
        {
          kind: "finish_run",
          outcome: { status: "succeeded", output: "ok" },
          at: newRun().createdAt,
        },
      ],
    }),
  );

  const terminal = await read(live);
  expect(terminal.events).toMatchObject([
    {
      runId,
      entity: "run",
      record: { status: "succeeded", input: null, output: null, truncatedFields: { output: 4 } },
    },
  ]);
  const waiting = live.read();
  abort.abort();
  expect(await waiting).toEqual({ value: undefined, done: true });
});

test("status replay still omits inputs deeper than SQLite's JSON limit", async () => {
  const { store, service } = fixture();
  const { cursor: after, epoch } = await Effect.runPromise(store.eventCursor());
  let input: Json = 1;

  for (let depth = 0; depth < 1002; depth++) {
    input = [input];
  }

  await Effect.runPromise(store.createRun({ ...newRun(), input }));
  const batch = await Effect.runPromise(store.eventBatch({ after, epoch, watch: "status" }));
  const events = await Effect.runPromise(service.events(batch!.events, "status"));
  expect(events).toMatchObject([
    { entity: "run", record: { input: null, truncatedFields: { input: 2005 } } },
  ]);
});

test("SSE rejects stale cursors even when the subscription hides the split commit", async () => {
  const { store, service, after, epoch, cursor } = await seededTransaction();
  const signal = new AbortController().signal;

  const rejected = (position: number, generation = epoch) =>
    expect(
      Effect.runPromise(
        eventStream(
          store,
          service,
          { after: position, epoch: generation, watch: "status" },
          signal,
        ),
      ),
    ).rejects.toMatchObject({ code: "stale_cursor" });

  await rejected(after + 1);
  await rejected(after, "other");
  await rejected(cursor + 1);
  await Effect.runPromise(store.pruneEvents("2029-10-22T00:00:00.000Z"));
  await rejected(after);
});

test("portable routes refuse a request body over their limit before parsing it", async () => {
  const { service, store } = fixture();

  const table = apiRoutes({
    service,
    store,
    cwd: "portable-workspace",
    daemon: {
      pid: 0,
      version: "0.0.0-test",
      startedAt: new Date(now).toISOString(),
      concurrency: 4,
    },
    maxBodyBytes: 64,
  });

  const request = new Request("https://loopy.example/api/loopies/absent/schedule", {
    method: "PUT",
    body: JSON.stringify({ cron: "* * * * *", input: { padding: "x".repeat(100) } }),
  });

  const response = await dispatch(table, request, new URL(request.url));
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({
    error: { code: "bad_request", message: "Body exceeds its 64 byte limit. Send a smaller body." },
  });
});
