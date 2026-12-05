import type { RateLimitResult } from "@loopy/core";
import type { SqlContext } from "./context";
import { utc } from "./timestamps";

type RateLimitWindow = { windowStart: string; count: number };

function acquireWindow(
  window: RateLimitWindow | undefined,
  count: number,
  windowMs: number,
  now: string,
) {
  const nowIso = utc(now);
  const nowMs = Date.parse(nowIso);

  const current =
    !window || nowMs >= Date.parse(utc(window.windowStart)) + windowMs
      ? { windowStart: nowIso, count: 0 }
      : window;

  if (current.count >= count) {
    return {
      result: {
        ok: false,
        retryAt: utc(Date.parse(current.windowStart) + windowMs),
      } satisfies RateLimitResult,
      window: current,
    };
  }

  return {
    result: { ok: true } satisfies RateLimitResult,
    window: { ...current, count: current.count + 1 },
  };
}

export function acquireRateLimit(
  ctx: SqlContext,
  limit: { key: string; count: number; windowMs: number; now: string },
) {
  const window =
    ctx.db
      .query<RateLimitWindow, [string]>(
        "SELECT window_start AS windowStart,count FROM rate_limits WHERE key=?",
      )
      .get(limit.key) ?? undefined;

  const acquired = acquireWindow(window, limit.count, limit.windowMs, limit.now);
  ctx.db
    .query(
      "INSERT INTO rate_limits VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET window_start=excluded.window_start,count=excluded.count",
    )
    .run(limit.key, acquired.window.windowStart, acquired.window.count);

  return acquired.result;
}
