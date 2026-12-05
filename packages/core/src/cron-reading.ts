import { Result } from "effect";
import { type CronAlias, cronAlias, parseUnsignedInt, parseWeekday, tryParseCron } from "./cron";

const ALIAS_READINGS = {
  "@hourly": "Every hour at :00",
  "@daily": "Daily at 00:00",
  "@weekly": "At 00:00 on Sunday",
  "@monthly": "At 00:00 on day 1 of the month",
  "@yearly": "At 00:00 on January 1",
} satisfies Record<CronAlias, string>;

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

const pad = (value: number) => String(value).padStart(2, "0");

function dayRange(token: string): string | undefined {
  const [from = "", to = from, ...rest] = token.split("-");

  if (rest.length > 0 || token.includes("/")) {
    return undefined;
  }

  const first = parseWeekday(from);
  const last = parseWeekday(to);

  if (first === undefined || last === undefined) {
    return undefined;
  }

  if (first === 0 && last === 7) {
    return "Sunday to Saturday";
  }

  return first === last ? DAYS[first % 7] : `${DAYS[first % 7]} to ${DAYS[last % 7]}`;
}

function days(dayOfMonth: string, dayOfWeek: string): string | undefined {
  if (dayOfMonth !== "*") {
    const day = parseUnsignedInt(dayOfMonth);

    return dayOfWeek === "*" && day !== undefined ? `day ${day} of the month` : undefined;
  }

  const parts = dayOfWeek.split(",").map(dayRange);

  return parts.every((part): part is string => part !== undefined)
    ? new Intl.ListFormat("en").format(parts)
    : undefined;
}

function interval(token: string, cycle: number): string | undefined {
  const step = token.startsWith("*/") ? parseUnsignedInt(token.slice(2)) : undefined;

  return step !== undefined && step > 0 && cycle % step === 0 ? String(step) : undefined;
}

// Only uniform intervals get an interval reading; cron steps restart at each boundary.
function recurring(minute: string, hour: string): string | undefined {
  const minutes = interval(minute, 60);
  const hours = interval(hour, 24);

  if (minutes !== undefined && hour === "*") {
    return `Every ${minutes} minutes`;
  }

  return minute === "0" && hours !== undefined ? `Every ${hours} hours at :00` : undefined;
}

export function describeCron(expression: string): string | undefined {
  const alias = cronAlias(expression);

  if (alias !== undefined) {
    return ALIAS_READINGS[alias];
  }

  const parsed = tryParseCron(expression);

  if (Result.isFailure(parsed) || parsed.success.fields.month !== "*") {
    return undefined;
  }

  const { minute, hour, dayOfMonth, dayOfWeek } = parsed.success.fields;
  const min = parseUnsignedInt(minute);
  const hr = parseUnsignedInt(hour);
  const at = min !== undefined && hr !== undefined ? `${pad(hr)}:${pad(min)}` : undefined;

  if (dayOfMonth === "*" && dayOfWeek === "*") {
    return at === undefined ? recurring(minute, hour) : `Daily at ${at}`;
  }

  const on = days(dayOfMonth, dayOfWeek);

  return at !== undefined && on !== undefined ? `At ${at} on ${on}` : undefined;
}
