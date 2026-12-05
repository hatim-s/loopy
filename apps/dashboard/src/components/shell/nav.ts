import type { IconName } from "../ui/icon";

/** The sections, in sidebar order. The sidebar and the breadcrumbs both read this table. */
export const NAV = [
  { to: "/", label: "Overview", icon: "overview", warn: false },
  { to: "/loopies", label: "Loopies", icon: "loopies", warn: false },
  { to: "/runs", label: "Runs", icon: "runs", warn: true },
  { to: "/observability", label: "Logs and events", icon: "logs", warn: false },
  { to: "/schedules", label: "Schedules", icon: "schedules", warn: false },
] as const satisfies readonly { to: string; label: string; icon: IconName; warn: boolean }[];

export type NavItem = (typeof NAV)[number];

export type NavPath = NavItem["to"];
