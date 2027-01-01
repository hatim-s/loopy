import { currentBuilder } from "../loopy";
import { type AuthorValue, isRef, type Ref, serialize, serializeRef } from "../ref";

export function format(
  template: string,
  values: Readonly<
    Record<string, string | number | boolean | Ref<string | number | boolean | undefined>>
  >,
) {
  const builder = currentBuilder();

  return builder.add<string>({
    kind: "format",
    template,
    values: Object.fromEntries(
      Object.entries(values).map(([key, value]) => [
        key,
        isRef(value) ? serializeRef(value, builder) : value,
      ]),
    ),
  });
}

export function log(message: string | Ref<string>, data?: AuthorValue) {
  const builder = currentBuilder();

  return builder.add<null>({
    kind: "log",
    message: serialize(message, builder),
    data: serialize(data, builder),
  });
}

export function now() {
  return currentBuilder().add<string>({ kind: "now" });
}

export function uuid() {
  return currentBuilder().add<string>({ kind: "uuid" });
}

export function random() {
  return currentBuilder().add<number>({ kind: "random" });
}
