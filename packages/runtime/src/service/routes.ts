import {
  API_MOUNT,
  boundaryOptions,
  type DaemonView,
  type DashboardReader,
  DEFAULT_ERROR_MESSAGES,
  ERROR_STATUS,
  type ErrorCode,
  encodeBoundary,
  routes,
} from "@loopy/contract";
import type { Store } from "@loopy/core";
import { Cause, Effect, Exit, Schema } from "effect";
import { acceptsGzip, gzipStream, readBoundedBody } from "../http";
import { ServiceError } from "./error";
import { type EventReader, eventStream } from "./events";
import type { Service } from "./service";

// BOUNDARY: Route endpoints encode responses through their schema before calling this.
function json(data: unknown, status = 200, request?: Request): Response {
  const body = JSON.stringify(data);
  const gzip = body.length >= 8192 && request?.method === "GET" && acceptsGzip(request);

  return new Response(gzip ? gzipStream(new Blob([body])) : body, {
    status,
    headers: {
      "Content-Type": "application/json;charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      Vary: "Accept-Encoding",
      ...(gzip && { "Content-Encoding": "gzip" }),
    },
  });
}

export function errorResponse(code: ErrorCode, message = DEFAULT_ERROR_MESSAGES[code]): Response {
  return json({ error: { code, message } }, ERROR_STATUS[code]);
}

export type RouteDependencies = {
  service: Service;
  onError?: (cause: Cause.Cause<unknown>) => void;
  store: Pick<Store, "nextWakeAt"> & Pick<DashboardReader, "runningCount"> & EventReader;
  /** The workspace a request means when it names none. */
  cwd: string;
  maxBodyBytes: number;
  daemon: Pick<DaemonView, "pid" | "version" | "startedAt" | "concurrency">;
};

type Schemas<P, Q, B, R> = {
  method: string;
  path: string;
  params: Schema.Codec<P, unknown>;
  query: Schema.Codec<Q, unknown>;
  body: Schema.Codec<B, unknown>;
  response: Schema.Codec<R, unknown>;
};

type Search = (url: URL, request: Request) => Record<string, string>;

const searchParams: Search = (url) => (url.search ? Object.fromEntries(url.searchParams) : {});

// A reconnecting EventSource resumes from the frame id it last received.
const eventSearch: Search = (url, request) => {
  const last = request.headers.get("Last-Event-ID");

  return last === null
    ? searchParams(url, request)
    : { ...searchParams(url, request), after: last };
};

type Handler<P, Q, B, R, E> = (context: {
  params: P;
  query: Q;
  body: B;
  request: Request;
  /** The workspace the query or body names, or the host's own when it names none. */
  workspace: string;
}) => Effect.Effect<R | Response, E>;

const namesWorkspace = Schema.is(Schema.Struct({ workspace: Schema.String }));

function makeEndpoint<P, Q, B, R, E>(
  route: Schemas<P, Q, B, R>,
  handle: Handler<P, Q, B, R, E>,
  { onError, maxBodyBytes, cwd }: Pick<RouteDependencies, "onError" | "maxBodyBytes" | "cwd">,
  search: Search,
) {
  const workspace = (...values: unknown[]) => values.find(namesWorkspace)?.workspace ?? cwd;
  const encode = encodeBoundary(route.response);

  const decode = Schema.decodeUnknownEffect(
    Schema.Struct({ params: route.params, query: route.query, body: route.body }),
    boundaryOptions,
  );

  return {
    method: route.method,
    parts: `${API_MOUNT}${route.path}`.split("/"),
    async handle(params: Record<string, string>, request: Request, url: URL) {
      const hasBody = request.method === "POST" || request.method === "PUT";
      const input = hasBody && request.body ? readJson(request.body, maxBodyBytes) : Effect.void;

      const exit = await Effect.runPromiseExit(
        input.pipe(
          Effect.flatMap((body) =>
            decode({ params, query: search(url, request), body }).pipe(Effect.mapError(badRequest)),
          ),
          Effect.flatMap((parsed) =>
            handle({
              ...parsed,
              request,
              workspace: workspace(parsed.query, parsed.body),
            }),
          ),
          Effect.map((result) =>
            result instanceof Response ? result : json(encode(result), 200, request),
          ),
        ),
      );

      if (Exit.isFailure(exit)) {
        const reasons = exit.cause.reasons;

        if (reasons.length === 1 && reasons[0] && Cause.isFailReason(reasons[0])) {
          const error = reasons[0].error;

          if (error instanceof ServiceError) {
            return errorResponse(error.code, error.message);
          }
        }

        onError?.(exit.cause);

        return errorResponse("internal");
      }

      return exit.value;
    },
  };
}

const badRequest = () => new ServiceError("bad_request");

const utf8 = new TextDecoder("utf-8", { fatal: true });

// BOUNDARY: Transport failures are defects. Reject malformed JSON and invalid UTF-8 as bad input.
const readJson = Effect.fn("Http.readJson")(function* (
  body: ReadableStream<Uint8Array>,
  maxBodyBytes: number,
) {
  const bytes = yield* readBoundedBody(body, maxBodyBytes).pipe(
    Effect.catchTag("BodyLimitError", (error) =>
      Effect.fail(new ServiceError("bad_request", error.message)),
    ),
  );

  const parsed: unknown = yield* Effect.try({
    try: () => JSON.parse(utf8.decode(bytes)),
    catch: badRequest,
  });

  return parsed;
});

export function apiRoutes({
  service,
  store,
  cwd,
  daemon,
  onError,
  maxBodyBytes,
}: RouteDependencies) {
  const endpoint = <P, Q, B, R, E>(
    route: Schemas<P, Q, B, R>,
    handle: Handler<P, Q, B, R, E>,
    search = searchParams,
  ) => makeEndpoint(route, handle, { onError, maxBodyBytes, cwd }, search);

  return [
    endpoint(routes.scheduleOverview, () => service.scheduleOverview()),
    endpoint(routes.secrets, () => service.listSecrets()),
    endpoint(routes.secretStatus, () => service.secretStatus()),
    endpoint(routes.putSecret, ({ params, body }) => service.putSecret(params.name, body.value)),
    endpoint(routes.importSecrets, ({ body: { entries, replace } }) =>
      service.importSecrets(entries, { replace }),
    ),
    endpoint(routes.deleteSecret, ({ params }) => service.deleteSecret(params.name)),
    endpoint(routes.generateTypes, ({ body }) =>
      service
        .generateTypes(body)
        .pipe(
          Effect.map((result) => (body.includeHelp === false ? { ...result, help: "" } : result)),
        ),
    ),
    endpoint(routes.resolveNamedHook, ({ params, body }) =>
      service.resolveNamedHook(params.id, params.name, body.payload),
    ),
    endpoint(routes.definition, ({ params }) => service.definition(params.slug)),
    endpoint(routes.catalog, ({ workspace }) => service.catalog(workspace)),
    endpoint(routes.saveRevision, ({ params, body }) => service.saveRevision(params.slug, body)),
    endpoint(routes.putLoopy, ({ params: { slug }, body }) => service.putLoopy(slug, body)),
    endpoint(routes.graph, ({ params: { slug } }) => service.graph(slug)),
    endpoint(routes.runGraph, ({ params: { id } }) => service.runGraph(id)),
    endpoint(routes.source, ({ params: { slug } }) => service.loopySource(slug)),
    endpoint(routes.runSource, ({ params: { id } }) => service.runSource(id)),
    endpoint(routes.overview, ({ query }) => service.overview(query)),
    endpoint(routes.executions, ({ params: { id }, query }) => service.executions(id, query)),
    endpoint(routes.execution, ({ params: { id }, query }) => service.execution(id, query)),
    endpoint(routes.scopes, ({ params: { id }, query }) => service.scopes(id, query)),
    endpoint(routes.runOutput, ({ params }) => service.runOutput(params.id)),
    endpoint(routes.runSummary, ({ params, query }) =>
      service.runSummary(params.id, query.payload),
    ),
    endpoint(routes.runPayload, ({ params: { id } }) => service.runPayload(id)),
    endpoint(routes.scopeItems, ({ params: { id }, query }) => service.scopeItems(id, query)),
    endpoint(routes.globalLogs, ({ query }) => service.globalLogs(query)),
    endpoint(routes.log, ({ params: { id } }) => service.log(id)),
    endpoint(routes.eventHistory, ({ query }) => service.eventHistory(query)),
    endpoint(routes.event, ({ params: { sequence } }) => service.event(sequence)),
    endpoint(routes.schedules, ({ workspace, query }) =>
      service.listSchedules(query.scope === "all" ? undefined : workspace),
    ),
    endpoint(routes.putSchedule, ({ params: { slug }, body, workspace }) =>
      service.putSchedule(slug, body, workspace),
    ),
    endpoint(routes.setScheduleEnabled, ({ params: { slug }, body, workspace }) =>
      service.setScheduleEnabled(slug, body.enabled, workspace),
    ),
    endpoint(routes.deleteSchedule, ({ params: { slug }, workspace }) =>
      service.deleteSchedule(slug, workspace),
    ),
    endpoint(routes.loopies, ({ workspace, query }) =>
      service.listLoopies(workspace, query.payload),
    ),
    endpoint(routes.recentRuns, ({ query }) => service.recentRuns(query)),
    endpoint(routes.runs, ({ query }) => service.listRuns(query)),
    endpoint(routes.run, ({ params: { id } }) => service.runSnapshot(id)),
    endpoint(routes.logs, ({ params: { id }, query }) => service.logs(id, query)),
    endpoint(routes.startRun, ({ params: { slug }, body, workspace }) =>
      service.startRun(slug, body.input, workspace),
    ),
    endpoint(routes.resumeRun, ({ params: { id } }) => service.resumeRun(id)),
    endpoint(routes.pauseRun, ({ params: { id } }) => service.pauseRun(id)),
    endpoint(routes.cancelRun, ({ params: { id } }) => service.cancelRun(id)),
    endpoint(routes.resolveHook, ({ params: { token }, body }) =>
      service.resolveHook(token, body.payload),
    ),
    // Daemon identity and capacity belong to the host, not the portable service.
    endpoint(routes.daemon, () =>
      Effect.gen(function* () {
        return {
          pid: daemon.pid,
          version: daemon.version,
          startedAt: daemon.startedAt,
          concurrency: daemon.concurrency,
          running: yield* store.runningCount(),
          nextWakeAt: (yield* store.nextWakeAt()) ?? null,
        };
      }),
    ),
    endpoint(
      routes.events,
      ({ query, request }) => eventStream(store, service, query, request.signal),
      eventSearch,
    ),
    endpoint(routes.cursor, () => service.cursor()),
  ];
}

function match(expected: string[], actual: string[]) {
  const params: Record<string, string> = {};

  // Endpoints with the same prefix usually differ at the last segment.
  for (let index = expected.length - 1; index >= 0; index--) {
    const part = expected[index]!;
    const value = actual[index]!;

    if (part.startsWith(":")) {
      params[part.slice(1)] = value;
    } else if (part !== value) {
      return undefined;
    }
  }

  return params;
}

export async function dispatch(table: ReturnType<typeof apiRoutes>, request: Request, url: URL) {
  let parts: string[];

  try {
    // A hook name can contain a slash. Decode each segment only after splitting.
    parts = url.pathname.split("/");

    if (url.pathname.includes("%")) {
      parts = parts.map(decodeURIComponent);
    }
  } catch (error) {
    if (error instanceof URIError) {
      return errorResponse("bad_request", "The request path has invalid percent-encoding.");
    }

    throw error;
  }

  for (const route of table) {
    if (route.method !== request.method || route.parts.length !== parts.length) {
      continue;
    }

    const params = match(route.parts, parts);

    if (params) {
      return await route.handle(params, request, url);
    }
  }

  return errorResponse("not_found");
}
