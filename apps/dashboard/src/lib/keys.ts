import type { RouteName, RunsQuery, ServerEvent } from "@loopy/contract";
import type { ApiInput } from "../backend/backend";

export const keys = {
  read: (name: RouteName, input: Pick<ApiInput<RouteName>, "params" | "query"> | null) =>
    ["read", name, input] as const,
  catalog: ["loopies", { catalog: true }],
  loopies: ["loopies"],
  workspaceLoopies: (workspace: string | null) => ["loopies", workspace] as const,
  scopes: (id: string, parentScope: string | null) => ["scopes", id, parentScope] as const,
  runLists: ["runs"],
  runPage: (query: RunsQuery) => ["runs", query] as const,
  run: (id: string) => ["run", id] as const,
  scheduleOverview: ["schedule-overview"] as const,
  schedules: (workspace: string | null) => ["schedules", workspace] as const,
} as const;

type DashboardKey = (typeof keys)[keyof typeof keys];

type QueryKey = DashboardKey extends infer Key
  ? Key extends (...args: never[]) => infer Result
    ? Result
    : Key
  : never;

declare module "@tanstack/react-query" {
  interface Register {
    queryKey: QueryKey;
    queryMeta: { refresh?: (event: ServerEvent) => boolean };
  }
}
