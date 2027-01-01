import type {
  EventPageQuery,
  ExecutionDetail,
  LogPageQuery,
  NodeRun,
  RunSnapshotView,
  RunStatus,
  ScopeItemsPage,
  SourceArtifact,
} from "@loopy/contract";
import type { Period } from "./period";

export type Loaded<T> =
  | { state: "loading" }
  | { state: "error"; error: Error }
  | { state: "ready"; data: T; fetching: boolean };

export type Lazy<T> = Loaded<T> | { state: "idle" };

type Page<Row> = {
  rows: Row[];
  /** Zero-based position of the first row in the filtered list, for "51 to 100". */
  offset: number;
  hasNext: boolean;
  hasPrevious: boolean;
};

export type Pager<Row, Extra = object> = Loaded<Page<Row> & Extra> & {
  next: () => void;
  previous: () => void;
};

export type RunListFilters = {
  slug?: string;
  workspace?: string;
  status?: RunStatus | "active";
  waiting?: boolean;
  /** Only runs created inside this window. Absent means every retained run. */
  period?: Period;
};

export type RunDetails = Omit<RunSnapshotView, "epoch" | "cursor">;

export type ScopeTuple = NodeRun["key"]["scope"];

export type ScopeItemRow = ScopeItemsPage["items"][number];

export type ScopeItemQuery = {
  nodeId: string;
  parentScope: ScopeTuple;
  status?: NodeRun["status"];
};

export type ExecutionRow = {
  execution: NodeRun;
  truncatedOutputBytes: number | null;
};

export type ExecutionSelection = { scope: ScopeTuple; row: Loaded<ExecutionRow | null> };

/** `attemptsIncomplete`: earlier attempts exist beyond the cap or before attempts were stored. */
export type ExecutionView = ExecutionDetail & { attemptsIncomplete: boolean };

export type SourceFile = Extract<SourceArtifact, { status: "available" }>["files"][number];

export type SourceRange = Extract<SourceArtifact, { status: "available" }>["ranges"][number];

type FeedFilters<T> = Omit<T, "before" | "after" | "from" | "to" | "limit">;

export type LogFilters = FeedFilters<LogPageQuery> & {
  /** Absent includes executions older than the preset windows. */
  period?: Period;
  tail: boolean;
};

export type EventFilters = FeedFilters<EventPageQuery> & { period: Period };

/**
 * How far a filtered scan reached. Selective filters stop after a bounded scan, so an empty
 * page can still have older pages, and the screen says where the search stopped.
 */
export type ScanInfo = {
  searchedBackTo: string | null;
  retained: { oldest: string; newest: string } | null;
};
