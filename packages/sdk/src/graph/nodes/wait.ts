import type { Duration, OutSchema } from "@loopy/core";
import { currentBuilder } from "../loopy";
import type { Infer, SchemaFields } from "../types";

export function wait<const S extends OutSchema>(
  label: string,
  options: { timeout?: Duration; payload: S },
) {
  return currentBuilder().add<Infer<S>, SchemaFields<S>>(
    { kind: "wait", timeout: options.timeout ?? null, payload: options.payload },
    label,
  );
}

export function sleep(duration: Duration) {
  return currentBuilder().add<null>({ kind: "sleep", duration });
}
