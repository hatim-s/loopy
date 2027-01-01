import { ERROR_FIELDS, formatBindingId } from "@loopy/core";
import { currentBuilder } from "../loopy";
import type { Condition, Ref } from "../ref";
import { type AuthorValue, serialize, serializeRef } from "../ref";
import type { InferRecord, Result } from "../types";

type Arm = () => AuthorValue;

export function branch<Y extends AuthorValue, N extends AuthorValue>(
  condition: Condition,
  arms: { yes: () => Y; no: () => N },
): Ref<Result<Y> | Result<N>> {
  const builder = currentBuilder();
  const predicate = condition.lower(builder);
  builder.validatePredicate(predicate);

  return builder.control("branch", () => ({
    arms: { yes: arms.yes, no: arms.no },
    node: (entry) => ({ kind: "branch", predicate, arms: { yes: entry("yes"), no: entry("no") } }),
  }));
}

export function switch_<A extends Record<string, Arm>>(
  on: Ref<string | number | boolean>,
  arms: A & { default: Arm },
): Ref<Result<ReturnType<A[keyof A]>>> {
  const builder = currentBuilder();
  const value = serializeRef(on, builder);
  const labels = Object.keys(arms).filter((label) => label !== "default");

  return builder.control("switch", () => ({
    arms,
    node: (entry) => ({
      kind: "switch",
      on: value,
      cases: Object.fromEntries(labels.map((label) => [label, entry(label)])),
      default: entry("default"),
    }),
  }));
}

type Collected<T> =
  | { ok: true; value: T }
  | { ok: false; error: { message: string; code: string } };

export function map<T, R extends AuthorValue, M extends "fail" | "collect">(
  over: Ref<T[]>,
  body: (item: Ref<T>, index: Ref<number>) => R,
  options: { concurrency?: number; onError: M },
): Ref<(M extends "collect" ? Collected<Result<R>> : Result<R>)[]> {
  const builder = currentBuilder();
  const items = serializeRef(over, builder);

  return builder.control("map", (owner) => {
    const item = formatBindingId(owner, "item");
    const index = formatBindingId(owner, "index");

    return {
      arms: { body: () => body(builder.ref(item), builder.ref(index)) },
      node: (entry) => ({
        kind: "map",
        over: items,
        body: entry("body"),
        item,
        index,
        concurrency: options.concurrency ?? 4,
        onError: options.onError,
      }),
    };
  });
}

export function parallel<A extends Record<string, Arm>>(
  arms: A,
): Ref<{ [K in keyof A]: Result<ReturnType<A[K]>> }, { [K in keyof A]: Result<ReturnType<A[K]>> }> {
  return currentBuilder().control("parallel", () => ({
    arms,
    node: (entry) => ({
      kind: "parallel",
      branches: Object.fromEntries(Object.keys(arms).map((label) => [label, entry(label)])),
    }),
  }));
}

export function finally_<R extends AuthorValue>(body: () => R, cleanup: Arm): Ref<Result<R>> {
  return currentBuilder().control("finally", () => ({
    arms: { body, cleanup },
    node: (entry) => ({ kind: "finally", body: entry("body"), cleanup: entry("cleanup") }),
  }));
}

export function rescue<R extends AuthorValue, H extends AuthorValue>(
  body: () => R,
  handler: (error: Ref<InferRecord<typeof ERROR_FIELDS>, InferRecord<typeof ERROR_FIELDS>>) => H,
): Ref<Result<R> | Result<H>> {
  const builder = currentBuilder();

  return builder.control("rescue", (owner) => {
    const error = formatBindingId(owner, "error");

    return {
      arms: {
        body,
        handler: () => handler(builder.ref(error, { kind: "record", fields: ERROR_FIELDS })),
      },
      node: (entry) => ({ kind: "rescue", body: entry("body"), handler: entry("handler"), error }),
    };
  });
}

export function fail(message: string | Ref<string>): Ref<never> {
  const builder = currentBuilder();

  return builder.add({ kind: "fail", message: serialize(message, builder) });
}
