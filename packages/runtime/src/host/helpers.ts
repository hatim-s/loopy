import { Cause, Clock, Effect } from "effect";

export const clockIso = Effect.map(Clock.currentTimeMillis, (now) => new Date(now).toISOString());

export function causeOnlyInstanceOf<E, T extends Error>(
  cause: Cause.Cause<E>,
  ctor: abstract new (...args: never[]) => T,
): boolean {
  return (
    cause.reasons.length > 0 &&
    cause.reasons.every((reason) => Cause.isFailReason(reason) && reason.error instanceof ctor)
  );
}
