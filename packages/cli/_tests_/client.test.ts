import { expect, test } from "bun:test";
import { routes, type ServerEvent } from "@loopy/contract";
import { eventFrame } from "@loopy/contract/server";
import type { Json } from "@loopy/core";
import { Effect } from "effect";
import { publishDaemonFile } from "../../runtime/_tests_/fixtures/daemon-file";
import { qualityTestRoot } from "../../runtime/_tests_/fixtures/quality-test-root";
import { onCleanup } from "../../runtime/_tests_/fixtures/test-scope";
import { HttpError, request, requestIfRunning, TransportError } from "../src/client";
import { followEvents } from "../src/events";

async function withHttp(
  body: Json,
  status: number,
  use: (context: { home: string; cwd: string }, requests: () => string[]) => Promise<void>,
) {
  const root = qualityTestRoot("cli-http");
  const authorizations: (string | null)[] = [];
  const requests: string[] = [];

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      authorizations.push(req.headers.get("authorization"));
      requests.push(`${req.method} ${new URL(req.url).pathname}`);

      return Response.json(body, { status });
    },
  });

  onCleanup(() => server.stop(true));
  publishDaemonFile(root, {
    port: server.port!,
    token: "fixture-token",
  });
  await use({ home: root, cwd: root }, () => requests);
  expect(authorizations.every((value) => value === "Bearer fixture-token")).toBe(true);
}

test("HTTP client fills the contract route, decodes the response and keeps error identity without retry", async () => {
  await withHttp(["TOKEN"], 200, async (context) => {
    expect(await Effect.runPromise(request(context, routes.secrets, {}))).toEqual(["TOKEN"]);
  });
  await withHttp(
    { error: { code: "not_found", message: "No run 'missing'." } },
    404,
    async (context, requests) => {
      const result = await Effect.runPromise(
        Effect.flip(request(context, routes.cancelRun, { params: { id: "missing/run" } })),
      );

      expect(result).toBeInstanceOf(HttpError);
      expect(result).toMatchObject({
        status: 404,
        code: "not_found",
        message: "No run 'missing'.",
      });
      expect(requests()).toEqual(["POST /api/runs/missing%2Frun/cancel"]);
    },
  );
});

test("HTTP client rejects malformed success and error envelopes", async () => {
  for (const [body, status] of [
    [{ unexpected: true }, 200],
    [{ error: { message: "missing code" } }, 400],
  ] as const) {
    await withHttp(body, status, async (context, requests) => {
      expect(
        await Effect.runPromise(Effect.flip(request(context, routes.secrets, {}))),
      ).toBeInstanceOf(TransportError);
      expect(requests()).toHaveLength(1);
    });
  }
});

test("transport errors name the daemon, the cause and the next step", async () => {
  await withHttp({ unexpected: true }, 200, async (context) => {
    const error = await Effect.runPromise(Effect.flip(request(context, routes.secrets, {})));
    expect(error.message).toContain(`PID ${process.pid}`);
    expect(error.message).toContain("does not match this CLI version");
    expect(error.message).not.toContain("fixture-token");
  });

  const home = qualityTestRoot("cli-refused");
  const closed = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = closed.port!;
  await closed.stop(true);
  publishDaemonFile(home, { port, token: "fixture-token" });

  const refused = await Effect.runPromise(
    Effect.flip(request({ home, cwd: home }, routes.cancelRun, { params: { id: "run" } })),
  );

  expect(refused.message).toBe(
    `Daemon HTTP fetch failed for PID ${process.pid} on port ${port}: the connection was refused. Check it with loopy daemon status. If it stays unreachable, stop PID ${process.pid} so the next command starts a new daemon. The POST request may have reached the daemon. Check its result before retrying.`,
  );
});

test("requestIfRunning returns null without starting a daemon and queries a published one", async () => {
  const emptyHome = qualityTestRoot("cli-no-daemon");
  expect(await Effect.runPromise(requestIfRunning({ home: emptyHome }, routes.secrets, {}))).toBe(
    null,
  );
  await withHttp(["TOKEN"], 200, async (context) => {
    expect(await Effect.runPromise(requestIfRunning(context, routes.secrets, {}))).toEqual([
      "TOKEN",
    ]);
  });
});

test("a filtered event reader reconnects at the transaction ID after a partial frame", async () => {
  const root = qualityTestRoot("cli-reconnect");
  const requests: string[] = [];

  const log = (sequence: number): ServerEvent => ({
    sequence,
    at: "2026-12-12T00:00:00.000Z",
    txn: `txn-${sequence}`,
    entity: "log",
    kind: "written",
    runId: "run",
    record: {
      runId: "run",
      seq: sequence,
      position: { kind: "node", executionKey: "run/node", attempt: 1, index: sequence },
      level: "info",
      message: "stdout",
      data: `log ${sequence}`,
      at: "2026-12-12T00:00:00.000Z",
    },
  });

  const first = eventFrame(13, [log(11)]);
  const second = eventFrame(14, [log(14)]);

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      expect(req.headers.get("authorization")).toBe("Bearer fixture-token");
      const url = new URL(req.url);
      requests.push(url.search);

      return new Response(requests.length === 1 ? `${first}${second.slice(0, -1)}` : second, {
        headers: { "Content-Type": "text/event-stream" },
      });
    },
  });

  onCleanup(() => server.stop(true));
  publishDaemonFile(root, {
    port: Number(server.url.port),
    token: "fixture-token",
  });

  const received: number[] = [];
  await Effect.runPromise(
    followEvents(
      { home: root, cwd: root },
      { after: 10, epoch: "e1", runId: "run", watch: "logs" },
      (batch) => {
        received.push(...batch.map((event) => event.sequence));

        return received.includes(14);
      },
    ),
  );

  expect(received).toEqual([11, 14]);
  expect(requests).toEqual([
    "?after=10&epoch=e1&runId=run&watch=logs",
    "?after=13&epoch=e1&runId=run&watch=logs",
  ]);
});
