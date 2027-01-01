import { makeServiceContext } from "./context";
import { makeDefinitionOperations } from "./definition";
import { makeRunOperations } from "./mutations";
import { makeRunQueries } from "./queries";
import type { ServiceOptions } from "./registry";
import { makeRunViews, type RunViews } from "./run-views";
import { makeScheduleOperations } from "./schedules";

export type Service = RunViews["queries"] &
  ReturnType<typeof makeDefinitionOperations> &
  ReturnType<typeof makeRunOperations> &
  ReturnType<typeof makeRunQueries> &
  ReturnType<typeof makeScheduleOperations>;

export function makeService(options: ServiceOptions): Service {
  const context = makeServiceContext(options);
  const views = makeRunViews(context);

  return {
    ...views.queries,
    ...makeDefinitionOperations(options),
    ...makeRunOperations(context, views),
    ...makeRunQueries(context, views),
    ...makeScheduleOperations(context),
  };
}
