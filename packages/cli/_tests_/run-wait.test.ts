import { expect, test } from "bun:test";
import {
  MAX_PREVIEW_BYTES,
  type RouteResult,
  type RunView,
  type routes,
  runView,
} from "@loopy/contract";
import { eventFrame } from "@loopy/contract/server";
import type { RunRecord } from "@loopy/core";
import { newRun } from "../../core/_tests_/fixtures/run";
import { publishDaemonFile } from "../../runtime/_tests_/fixtures/daemon-file";
import { qualityTestRoot } from "../../runtime/_tests_/fixtures/quality-test-root";
import { onCleanup } from "../../runtime/_tests_/fixtures/test-scope";
import { cli } from "./fixtures/cli";

const RUN = { ...newRun(), id: "run-123" };

const view = (run: RunRecord) => runView({ run, ownerStale: false, hook: undefined });

type FixtureOptions = {
  snapshot: () => RunView;
  uncertain?: () => boolean;
  stream?: (url: URL) => Response;
  output?: string;
};

function runFixture({ snapshot, stream, output, uncertain }: FixtureOptions) {
  const home = qualityTestRoot("run-wait");
  const requests: string[] = [];
  const starts: unknown[] = [];

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const key = `${req.method} ${url.pathname}`;
      requests.push(key);

      switch (key) {
        case `GET /api/loopies/${RUN.slug}/definition`:
          return Response.json({ input: { "wait?": "boolean" }, revision: RUN.revision });
        case `POST /api/loopies/${RUN.slug}/runs`:
          starts.push(await req.json());

          return Response.json(view(RUN));
        case `GET /api/runs/${RUN.id}/summary`:
          return Response.json({
            run: snapshot(),
            hasUncertainExecutions: uncertain?.() ?? false,
            epoch: "run-epoch",
            cursor: 4,
          } satisfies RouteResult<typeof routes.runSummary>);
        case "GET /api/events":
          return stream?.(url) ?? new Response(null, { status: 404 });
        case `GET /api/runs/${RUN.id}/output`:
          return Response.json({ output });
        default:
          return new Response(null, { status: 404 });
      }
    },
  });

  onCleanup(() => server.stop(true));
  publishDaemonFile(home, {
    port: server.port!,
    token: "fixture-token",
  });

  return { cwd: home, home, requests, starts };
}

test("run --wait reconnects from the last event, ignores other runs and emits full output JSON", async () => {
  const output = "x".repeat(MAX_PREVIEW_BYTES + 1);
  const finished = { ...RUN, status: "succeeded", output } as const;

  const other = eventFrame(5, [
    {
      sequence: 5,
      at: RUN.updatedAt,
      txn: "outcomes",
      runId: "other-run",
      entity: "run",
      kind: "finished",
      record: view({ ...RUN, id: "other-run", status: "failed", error: "Other run failed." }),
    },
  ]);

  const result = eventFrame(6, [
    {
      sequence: 6,
      at: RUN.updatedAt,
      txn: "outcomes",
      runId: RUN.id,
      entity: "run",
      kind: "finished",
      record: view(finished),
    },
  ]);

  const cursors: (string | null)[] = [];

  const f = runFixture({
    snapshot: () => view(cursors.length === 2 ? finished : { ...RUN, status: "running" }),
    output,
    stream: (url) => {
      const cursor = url.searchParams.get("after");
      cursors.push(cursor);
      expect(url.searchParams.get("epoch")).toBe("run-epoch");
      expect(url.searchParams.get("runId")).toBe(RUN.id);
      expect(url.searchParams.get("watch")).toBe("status");

      return new Response(cursor === "4" ? other : result, {
        headers: { "Content-Type": "text/event-stream" },
      });
    },
  });

  const command = await cli(f, "run", RUN.slug, "--wait", "--output-only", "--", "--wait", "true");
  expect(command).toMatchObject({ code: 0, stderr: "" });
  expect(JSON.parse(command.stdout)).toBe(output);
  expect(cursors).toEqual(["4", "5"]);
  expect(f.starts).toEqual([{ input: { wait: true }, workspace: f.cwd }]);
  expect(f.requests).toEqual([
    `GET /api/loopies/${RUN.slug}/definition`,
    `POST /api/loopies/${RUN.slug}/runs`,
    `GET /api/runs/${RUN.id}/summary`,
    "GET /api/events",
    "GET /api/events",
    `GET /api/runs/${RUN.id}/summary`,
    `GET /api/runs/${RUN.id}/output`,
  ]);
});

test("run --wait recovers a stale cursor without starting another run", async () => {
  const finished = { ...RUN, status: "succeeded", output: null } as const;
  let stale = false;

  const f = runFixture({
    snapshot: () => view(stale ? finished : RUN),
    stream: () => {
      stale = true;

      return Response.json(
        { error: { code: "stale_cursor", message: "Fetch a fresh snapshot." } },
        { status: 410 },
      );
    },
  });

  const result = await cli(f, "run", RUN.slug, "--wait", "--input-json", '{"wait":false}');
  expect(result).toMatchObject({ code: 0, stderr: "" });
  expect(JSON.parse(result.stdout)).toEqual(view(finished));
  expect(f.starts).toEqual([{ input: { wait: false }, workspace: f.cwd }]);
  expect(f.requests[0]).toBe(`POST /api/loopies/${RUN.slug}/runs`);
});

test("run --wait exits nonzero with the run ID when the snapshot is failed or cancelled", async () => {
  for (const [outcome, message] of [
    [{ status: "failed", error: "The step failed." }, "The step failed."],
    [{ status: "cancelled" }, "was cancelled"],
  ] as const) {
    const f = runFixture({ snapshot: () => view({ ...RUN, ...outcome }) });
    const result = await cli(f, "run", RUN.slug, "--wait", "--output-only");
    expect(result).toMatchObject({ code: 1, stdout: "" });
    expect(result.stderr).toContain(RUN.id);
    expect(result.stderr).toContain(message);
    expect(f.requests).not.toContain("GET /api/events");
  }
});

test("run rejects conflicting input and output flags before contacting the daemon", async () => {
  const f = runFixture({ snapshot: () => view(RUN) });
  const result = await cli(f, "run", RUN.slug, "--output-only");
  expect(result).toMatchObject({ code: 1, stdout: "", stderr: expect.stringContaining("--wait") });
  const conflict = await cli(f, "run", RUN.slug, "--input-json", "{}", "--input-file", "missing");
  expect(conflict).toMatchObject({ code: 1, stderr: expect.stringContaining("Choose one input") });
  expect(f.requests).toEqual([]);
});

test("run --wait warns on an uncertain rescue without polluting JSON output", async () => {
  const f = runFixture({
    snapshot: () => view({ ...RUN, status: "succeeded", output: "rescued" }),
    uncertain: () => true,
  });

  const result = await cli(f, "run", RUN.slug, "--wait", "--output-only");
  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout)).toBe("rescued");
  expect(result.stderr).toContain(`Run ${RUN.id} succeeded with an uncertain execution`);
});

test("inspect --wait --result attaches once and reads the final uncertainty and complete output", async () => {
  const output = "é".repeat(MAX_PREVIEW_BYTES);
  const finished = view({ ...RUN, status: "succeeded", output });
  let done = false;

  const f = runFixture({
    snapshot: () => (done ? finished : view(RUN)),
    uncertain: () => done,
    output,
    stream: () => {
      done = true;

      return new Response(
        eventFrame(5, [
          {
            sequence: 5,
            at: RUN.updatedAt,
            txn: "outcomes",
            runId: RUN.id,
            entity: "run",
            kind: "finished",
            record: finished,
          },
        ]),
        { headers: { "Content-Type": "text/event-stream" } },
      );
    },
  });

  const result = await cli(f, "inspect", RUN.id, "--wait", "--result");
  expect(result).toMatchObject({ code: 0, stderr: "" });
  const { id, slug, workspace, revision } = RUN;
  expect(JSON.parse(result.stdout)).toEqual({
    run: { id, slug, workspace, revision, status: "succeeded", output },
    hasUncertainExecutions: true,
  });
  expect(f.requests).toEqual([
    `GET /api/runs/${id}/summary`,
    "GET /api/events",
    `GET /api/runs/${id}/summary`,
    `GET /api/runs/${id}/output`,
  ]);
});

test("inspect keeps failed runs machine-readable and skips the stream for a terminal snapshot", async () => {
  const f = runFixture({ snapshot: () => view({ ...RUN, status: "failed", error: "No report." }) });
  const result = await cli(f, "inspect", RUN.id, "--wait", "--result");
  expect(result).toMatchObject({ code: 0, stderr: "" });
  expect(JSON.parse(result.stdout)).toMatchObject({
    run: { id: RUN.id, status: "failed", error: "No report." },
    hasUncertainExecutions: false,
  });
  expect(f.requests).toEqual([`GET /api/runs/${RUN.id}/summary`]);
});
