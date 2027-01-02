import { afterAll, expect, test } from "bun:test";
import { BackendError, type EventSubscription } from "../src/backend/backend";
import { localHttpBackend } from "../src/backend/local-http";
import { run as queued } from "./stream-fixtures";

const run = { ...queued, id: "run/1" };

type Seen = { method: string; path: string; authorization: string | null; body: string };

const seen: Seen[] = [];

let reply: () => Response = () => Response.json(run);

const server = Bun.serve({
  port: 0,
  async fetch(request) {
    const url = new URL(request.url);

    seen.push({
      method: request.method,
      path: `${url.pathname}${url.search}`,
      authorization: request.headers.get("authorization"),
      body: await request.text(),
    });

    return reply();
  },
});

afterAll(() => server.stop(true));

const backend = localHttpBackend({ baseUrl: server.url.origin, token: "secret" });

function last(): Seen | undefined {
  return seen.at(-1);
}

function subscription(signal = new AbortController().signal): EventSubscription {
  return { after: 10, epoch: "e1", signal, onState: () => undefined, onBatch: () => undefined };
}

test("each call uses the method and path from the route table, with the token", async () => {
  reply = () => Response.json(run);

  await backend.call("resumeRun", { params: { id: "run/1" } });
  expect(last()).toEqual({
    method: "POST",
    path: "/api/runs/run%2F1/resume",
    authorization: "Bearer secret",
    body: "",
  });

  await backend.call("resolveHook", {
    params: { token: "tok" },
    body: { payload: { approved: true } },
  });
  expect(last()?.method).toBe("POST");
  expect(last()?.path).toBe("/api/hooks/tok");
  expect(JSON.parse(last()?.body ?? "")).toEqual({ payload: { approved: true } });

  // A slug alone can name another project's loopy, so both calls carry the view's workspace.
  await backend.call("startRun", {
    params: { slug: "triage" },
    body: { input: { name: "Casey" }, workspace: "/work/a" },
  });
  expect(last()?.path).toBe("/api/loopies/triage/runs");
  expect(JSON.parse(last()?.body ?? "")).toEqual({
    input: { name: "Casey" },
    workspace: "/work/a",
  });

  await expect(
    backend.call("graph", { params: { slug: "triage" }, query: { workspace: "/work/a" } }),
  ).rejects.toBeInstanceOf(BackendError);
  expect(last()?.path).toBe("/api/loopies/triage/graph?workspace=%2Fwork%2Fa");

  reply = () => Response.json({ runs: [run], next: null });
  await backend.call("runs", { query: { slug: "triage", limit: 20 } });
  expect(last()?.method).toBe("GET");
  expect(last()?.path).toBe("/api/runs?slug=triage&limit=20");

  reply = () => Response.json([]);
  await backend.call("logs", { params: { id: "run/1" }, query: { after: 7 } });
  expect(last()?.path).toBe("/api/runs/run%2F1/logs?after=7");
});

test("a response that fails the route schema is rejected", async () => {
  reply = () => Response.json({ ...run, status: "exploded" });

  const failure = backend.call("cancelRun", { params: { id: "run/1" } });

  await expect(failure).rejects.toBeInstanceOf(BackendError);
  await expect(failure).rejects.toMatchObject({ code: "malformed_response" });
});

test.each([
  [401, "unauthorized"],
  [403, "forbidden"],
  [409, "not_claimable"],
  [500, "internal"],
] as const)("HTTP %i preserves the contract error %s", async (status, code) => {
  reply = () => Response.json({ error: { code, message: "Server guidance." } }, { status });

  const failure =
    status === 409
      ? backend.call("resumeRun", { params: { id: run.id } })
      : backend.call("loopies", {});

  await expect(failure).rejects.toBeInstanceOf(BackendError);
  await expect(failure).rejects.toMatchObject({ code, message: "Server guidance." });
});

test("frames split across chunks arrive as batches and a reconnect resumes after the last one", async () => {
  const event = (sequence: number) => ({
    sequence,
    at: run.createdAt,
    txn: `t${sequence}`,
    entity: "run",
    kind: "claimed",
    runId: run.id,
    record: run,
  });

  const body = `data: ${JSON.stringify([event(11)])}\n\n: ping\n\ndata: ${JSON.stringify([event(12)])}\n\n`;
  const middle = Math.floor(body.length / 2);
  let streamed = false;

  reply = () => {
    if (streamed) {
      return Response.json(
        { error: { code: "stale_cursor", message: "Refetch." } },
        { status: 410 },
      );
    }

    streamed = true;

    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(body.slice(0, middle)));
          controller.enqueue(new TextEncoder().encode(body.slice(middle)));
          controller.close();
        },
      }),
      { headers: { "Content-Type": "text/event-stream" } },
    );
  };

  const batches: number[][] = [];

  const reconnect = localHttpBackend({
    baseUrl: server.url.origin,
    token: "secret",
    pause: async () => {},
  });

  const end = await reconnect.events({
    ...subscription(),
    onBatch: (batch) => batches.push(batch.map((item) => item.sequence)),
  });

  expect(batches).toEqual([[11], [12]]);
  expect(end).toBe("reset");
  expect(last()?.path).toBe("/api/events?after=12&epoch=e1&watch=dashboard");
});

test("a malformed 410 is rejected instead of triggering reset", async () => {
  reply = () => Response.json({ error: "broken" }, { status: 410 });
  await expect(backend.events(subscription())).rejects.toMatchObject({
    code: "malformed_response",
  });
});

test("a valid non-cursor 410 preserves its error code", async () => {
  reply = () =>
    Response.json({ error: { code: "not_found", message: "Missing." } }, { status: 410 });
  await expect(backend.events(subscription())).rejects.toMatchObject({
    code: "not_found",
    message: "Missing.",
  });
});

test("a malformed frame cancels the open response stream", async () => {
  const cancelled = Promise.withResolvers<void>();
  reply = () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("data: broken\n\n"));
        },
        cancel() {
          cancelled.resolve();
        },
      }),
    );
  await expect(backend.events(subscription())).rejects.toMatchObject({
    code: "malformed_response",
  });
  await cancelled.promise;
});

test("byte-at-a-time CRLF frames deliver a batch", async () => {
  const bytes = new TextEncoder().encode(
    `data: ${JSON.stringify([
      {
        sequence: 11,
        at: run.createdAt,
        txn: "t11",
        entity: "run",
        kind: "claimed",
        runId: run.id,
        record: run,
      },
    ])}\r\n\r\n`,
  );

  let index = 0;
  reply = () =>
    new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (index === bytes.length) {
            controller.close();

            return;
          }

          controller.enqueue(bytes.slice(index, ++index));
        },
      }),
    );
  const controller = new AbortController();
  const batches: number[][] = [];
  await backend.events({
    ...subscription(controller.signal),
    onBatch: (batch) => {
      batches.push(batch.map((item) => item.sequence));
      controller.abort();
    },
  });
  expect(batches).toEqual([[11]]);
});

test("three empty EOFs back off for 500, 1000, then 2000 ms", async () => {
  const controller = new AbortController();
  const delays: number[] = [];
  let attempts = 0;

  reply = () => {
    attempts++;

    return new Response("");
  };

  const backoff = localHttpBackend({
    baseUrl: server.url.origin,
    token: "secret",
    pause: async (ms) => {
      delays.push(ms);

      if (delays.length === 3) {
        controller.abort();
      }
    },
  });

  await backoff.events(subscription(controller.signal));
  expect(delays).toEqual([500, 1000, 2000]);
  expect(attempts).toBe(3);
});

test("snapshot HTTP requests stop when their signal is aborted", async () => {
  const cancelled = Promise.withResolvers<void>();
  const body = Promise.withResolvers<void>();

  // Wait for the HTTP server to pull, not the stream constructor's eager prefill.
  reply = () =>
    new Response(
      new ReadableStream<Uint8Array>(
        {
          pull() {
            body.resolve();
          },
          cancel() {
            cancelled.resolve();
          },
        },
        { highWaterMark: 0 },
      ),
    );

  const controller = new AbortController();
  const requested = backend.call("run", { params: { id: run.id } }, controller.signal);
  await body.promise;
  const reason = new Error("fixture abort reason");
  controller.abort(reason);
  await expect(requested).rejects.toBe(reason);
  await cancelled.promise;
});

test("session cursor uses its route schema and waiting booleans survive URL encoding", async () => {
  reply = () => Response.json({ cursor: 42, epoch: "session" });
  expect(await backend.call("cursor", {}, AbortSignal.timeout(1000))).toEqual({
    cursor: 42,
    epoch: "session",
  });
  expect(last()?.path).toBe("/api/cursor");
  reply = () => Response.json({ runs: [], next: null });
  await backend.call("runs", { query: { status: "suspended", waiting: true } });
  expect(last()?.path).toBe("/api/runs?status=suspended&waiting=true");
  reply = () => Response.json({ cursor: "bad", epoch: "session" });
  await expect(backend.call("cursor", {}, AbortSignal.timeout(1000))).rejects.toMatchObject({
    code: "malformed_response",
  });
});
