import {
  type Graph,
  type Json,
  MAX_PREVIEW_BYTES,
  outputBytes,
  type RunRecord,
  type RuntimeEvent,
  type Schedule,
} from "@loopy/core";
import type { PendingHook, RunPreview, ScheduleSummary, StatusCounts } from "./dashboard-reader";
import type { GraphView } from "./graph";
import type { LoopyView, RunView, ScheduleView, ServerEvent } from "./views";

type RunViewOptions = {
  run: RunPreview;
  payload?: "omit" | "omit-input";
  hook: PendingHook | undefined;
  // The store decides staleness because only it knows whether a local owner is still alive.
  ownerStale: boolean;
};

function outcome(run: RunRecord) {
  switch (run.status) {
    case "succeeded":
      return { status: run.status, output: run.output };
    case "failed":
      return { status: run.status, error: run.error };
    case "suspended":
      return { status: run.status, wakeAt: run.wakeAt };
    default:
      return { status: run.status };
  }
}

function previewPayload(
  value: Json,
  limit = MAX_PREVIEW_BYTES,
): { value: Json; bytes: number | null } {
  const bytes = outputBytes(value);

  return bytes > limit ? { value: null, bytes } : { value, bytes: null };
}

export function previewRun(run: RunPreview, payload?: RunViewOptions["payload"]): RunPreview {
  const result = outcome(run);
  const input = previewPayload(run.input, payload ? 0 : MAX_PREVIEW_BYTES);
  const truncatedFields = { ...run.truncatedFields };

  if (input.bytes !== null) {
    truncatedFields.input ??= input.bytes;
  }

  if (result.status === "succeeded") {
    const output = previewPayload(result.output, payload === "omit" ? 0 : MAX_PREVIEW_BYTES);
    result.output = output.value;

    if (output.bytes !== null) {
      truncatedFields.output ??= output.bytes;
    }
  }

  return {
    id: run.id,
    slug: run.slug,
    revision: run.revision,
    workspace: run.workspace,
    input: input.value,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    owner: run.owner,
    ...result,
    ...(Object.keys(truncatedFields).length && { truncatedFields }),
  };
}

export function runView({ run, payload, ownerStale, hook }: RunViewOptions): RunView {
  const owner = run.owner
    ? { pid: run.owner.pid, host: run.owner.host, heartbeatAt: run.owner.heartbeatAt }
    : null;

  return {
    ...previewRun(run, payload),
    owner,
    ownerStale: owner !== null && ownerStale,
    waitingOn: hook
      ? {
          hook: hook.name,
          token: hook.token,
          seq: hook.seq,
          expiresAt: hook.expiresAt,
          since: hook.createdAt,
        }
      : null,
  };
}

type SavedLoopyInput = Pick<LoopyView, "slug" | "workspace" | "scope" | "mode" | "input"> & {
  description: string | null;
  schedule: Graph["meta"]["schedule"];
};

function loopySchedule(
  schedule: ScheduleSummary | null,
  declared: SavedLoopyInput["schedule"],
): LoopyView["schedule"] {
  if (schedule === null) {
    return declared && { state: "declared", cron: declared.cron, tz: declared.tz };
  }

  return {
    state: "saved",
    cron: schedule.cron,
    tz: schedule.tz,
    enabled: schedule.enabled,
    nextFireAt: schedule.nextFireAt,
  };
}

export function loopyView(
  saved: SavedLoopyInput,
  schedule: ScheduleSummary | null,
  runs: { counts: StatusCounts; latest: RunView[] },
): LoopyView {
  return {
    slug: saved.slug,
    workspace: saved.workspace,
    description: saved.description,
    scope: saved.scope,
    mode: saved.mode,
    input: saved.input,
    schedule: loopySchedule(schedule, saved.schedule),
    lastRun: runs.latest[0] ?? null,
    latestRuns: runs.latest,
    counts: runs.counts,
  };
}

type NodeEvent = Extract<RuntimeEvent, { entity: "node" }>;

type NodeEventView = Extract<ServerEvent, { entity: "node" }>;

/** Event history serves node records whole; the input view stays with execution detail. */
export function nodeDetailEvent(event: NodeEvent): NodeEventView {
  const record = { ...event.record };
  delete record.inputView;

  return { ...event, record };
}

// Each open dashboard receives node events across every run. Details load on selection.
export const DASHBOARD_NODE_BYTES = 256;

export function eventPreview(
  event: Extract<RuntimeEvent, { entity: "node" | "log" }>,
  dashboard: boolean,
) {
  if (event.entity === "log") {
    return dashboard ? { ...event, record: { ...event.record, data: undefined } } : event;
  }

  return nodeEventPreview(event, dashboard);
}

function nodeEventPreview(event: NodeEvent, dashboard: boolean): NodeEventView {
  const view = nodeDetailEvent(event);

  if (view.record.status !== "succeeded" || view.truncatedOutputBytes !== undefined) {
    return view;
  }

  const limit = view.record.key.scope.length ? 0 : DASHBOARD_NODE_BYTES;
  const output = previewPayload(view.record.output, dashboard ? limit : MAX_PREVIEW_BYTES);

  return output.bytes === null
    ? view
    : { ...view, truncatedOutputBytes: output.bytes, record: { ...view.record, output: null } };
}

export function scheduleView(schedule: Schedule, failure: ScheduleView["failure"]): ScheduleView {
  return { ...schedule, lastFireKey: schedule.lastFireKey ?? null, failure };
}

export function serverEvent(
  event: RuntimeEvent,
  view: (run: RunRecord) => RunView,
  dashboard = false,
): ServerEvent {
  switch (event.entity) {
    case "run": {
      return { ...event, record: view(event.record) };
    }

    case "node":
    case "log":
      return eventPreview(event, dashboard);
    case "schedule": {
      return event.kind === "deleted"
        ? event
        : { ...event, record: scheduleView(event.record, event.record.failure) };
    }

    default: {
      return event;
    }
  }
}

export function graphView(graph: Graph): GraphView {
  return {
    ...graph,
    nodes: graph.nodes.map((node) => {
      if (node.kind === "code") {
        return { ...node, module: { name: node.module.path.split("/").at(-1) ?? "" } };
      }

      return node.kind === "command" ? { ...node, parse: node.parse !== null } : node;
    }),
  };
}
