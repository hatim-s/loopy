import type { Command } from "./command";
import { cancel } from "./commands/cancel";
import { catalogMigrate, catalogRollback } from "./commands/catalog";
import { completion, makeCompleteCommand } from "./commands/completion";
import {
  daemonInstall,
  daemonRestart,
  daemonRun,
  daemonStatus,
  daemonStop,
  daemonUninstall,
} from "./commands/daemon";
import { graph } from "./commands/graph";
import { hook } from "./commands/hook";
import { inspect } from "./commands/inspect";
import { list } from "./commands/list";
import { logs } from "./commands/logs";
import { resume } from "./commands/resume";
import { run } from "./commands/run";
import { runs } from "./commands/runs";
import { save } from "./commands/save";
import { schedule, schedules } from "./commands/schedule";
import {
  secretsImport,
  secretsList,
  secretsRemove,
  secretsSet,
  secretsStatus,
} from "./commands/secrets";
import { stop } from "./commands/stop";
import { types } from "./commands/types";
import { ui } from "./commands/ui";

/** Usage lists commands in this order. */
export const COMMANDS: readonly Command[] = [
  graph,
  save,
  catalogMigrate,
  catalogRollback,
  list,
  run,
  runs,
  inspect,
  logs,
  hook,
  stop,
  resume,
  cancel,
  schedule,
  schedules,
  daemonRun,
  daemonInstall,
  daemonUninstall,
  daemonStatus,
  daemonStop,
  daemonRestart,
  types,
  secretsSet,
  secretsImport,
  secretsList,
  secretsStatus,
  secretsRemove,
  ui,
  completion,
  makeCompleteCommand(() => COMMANDS),
];
