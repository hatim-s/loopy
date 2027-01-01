import type { RateLimitResult } from "@loopy/core";
import type { SqlContext } from "./context";
import { utc } from "./timestamps";

export function acquireRateLimit(
  ctx: SqlContext,
  { key, count, windowMs, now }: { key: string; count: number; windowMs: number; now: string },
): RateLimitResult {
  const previous = ctx.db
    .query<{ start: string; count: number }, [string]>(
      "SELECT window_start AS start,count FROM rate_limits WHERE key=?",
    )
    .get(key);

  const at = utc(now);

  const current =
    !previous || Date.parse(at) >= Date.parse(utc(previous.start)) + windowMs
      ? { start: at, count: 0 }
      : previous;

  const ok = current.count < count;

  if (ok || current !== previous) {
    ctx.db
      .query(
        "INSERT INTO rate_limits VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET window_start=excluded.window_start,count=excluded.count",
      )
      .run(key, current.start, current.count + Number(ok));
  }

  return ok ? { ok } : { ok, retryAt: utc(Date.parse(current.start) + windowMs) };
}
