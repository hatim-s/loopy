import type { Duration, GraphRetry, OutSchema, RateLimit } from "@loopy/core";
import { retryPolicy } from "../builder";
import { currentBuilder } from "../loopy";
import { type AuthorValue, serializeValues } from "../ref";
import type { Infer, SchemaFields } from "../types";

export function code<const S extends OutSchema>(
  label: string,
  options: {
    in: Readonly<Record<string, AuthorValue>>;
    out: S;
    module: string;
    retry?: Partial<GraphRetry>;
    rateLimit?: RateLimit;
    timeout?: Duration;
  },
) {
  const builder = currentBuilder();

  return builder.add<Infer<S>, SchemaFields<S>>(
    {
      kind: "code",
      in: serializeValues(options.in, builder),
      out: options.out,
      module: { path: options.module, bundleHash: null },
      rateLimit: options.rateLimit ?? null,
      retry: retryPolicy(options.retry),
      timeout: options.timeout ?? null,
    },
    label,
  );
}
