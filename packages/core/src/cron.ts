import { Result } from "effect";

type CronField = { values: ReadonlySet<number>; restricted: boolean };

type CronFields = {
  minute: string;
  hour: string;
  dayOfMonth: string;
  month: string;
  dayOfWeek: string;
};

type CronSchedule = Record<keyof CronFields, CronField>;

const DIGITS = /^\d+$/u;

const MONTHS = "jan feb mar apr may jun jul aug sep oct nov dec".split(" ");

const CRON_WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

const CRON_ALIASES = {
  "@hourly": "0 * * * *",
  "@daily": "0 0 * * *",
  "@weekly": "0 0 * * 0",
  "@monthly": "0 0 1 * *",
  "@yearly": "0 0 1 1 *",
} as const;

export type CronAlias = keyof typeof CRON_ALIASES;

export function parseUnsignedInt(text: string): number | undefined {
  if (!DIGITS.test(text)) {
    return undefined;
  }

  const value = Number(text);

  return Number.isSafeInteger(value) ? value : undefined;
}

export function parseWeekday(text: string): number | undefined {
  const named = CRON_WEEKDAYS.indexOf(text.toLowerCase());

  if (named >= 0) {
    return named;
  }

  const value = parseUnsignedInt(text);

  return value !== undefined && value <= 7 ? value : undefined;
}

export function cronAlias(expression: string): CronAlias | undefined {
  const name = expression.trim().toLowerCase();

  return Object.keys(CRON_ALIASES).find((alias): alias is CronAlias => alias === name);
}

const MINUTE_MS = 60_000;

const DAY_MS = 86_400_000;

type FieldSpec = { name: string; min: number; max: number; names: string[] };

function invalidMessage(spec: FieldSpec, token: string): string {
  return `Invalid ${spec.name} token '${token}'. Use a value, list, ascending range, or positive step within ${spec.min}-${spec.max}.`;
}

function fieldValue(text: string, spec: FieldSpec): number | undefined {
  const named = spec.names.indexOf(text.toLowerCase());
  const value = named >= 0 ? named + spec.min : parseUnsignedInt(text);

  return value !== undefined && value >= spec.min && value <= spec.max ? value : undefined;
}

function parseToken(token: string, spec: FieldSpec): Result.Result<number[], string> {
  const [base = "", stepText, extra] = token.split("/");
  const step = stepText === undefined ? 1 : parseUnsignedInt(stepText);

  if (extra !== undefined || step === undefined || step < 1) {
    return Result.fail(invalidMessage(spec, token));
  }

  const bounds = base.split("-");
  const start = base === "*" ? spec.min : fieldValue(bounds[0] ?? "", spec);
  let end = start;

  if (base === "*" || (bounds.length === 1 && stepText !== undefined)) {
    end = spec.max;
  } else if (bounds.length === 2) {
    end = fieldValue(bounds[1] ?? "", spec);
  }

  if (bounds.length > 2 || start === undefined || end === undefined || start > end) {
    return Result.fail(invalidMessage(spec, token));
  }

  const values: number[] = [];

  for (let value = start; value <= end; value += step) {
    values.push(spec.name === "day-of-week" ? value % 7 : value);
  }

  return Result.succeed(values);
}

function parseField(text: string, spec: FieldSpec): Result.Result<CronField, string> {
  const values = new Set<number>();

  for (const token of text.split(",")) {
    const parsed = parseToken(token, spec);

    if (Result.isFailure(parsed)) {
      return Result.fail(parsed.failure);
    }

    for (const value of parsed.success) {
      values.add(value);
    }
  }

  return Result.succeed({ values, restricted: !text.startsWith("*") });
}

function splitCronFields(expression: string): Result.Result<CronFields, string> {
  const alias = cronAlias(expression);
  const expanded = alias === undefined ? expression : CRON_ALIASES[alias];
  const fields = expanded.trim().split(/\s+/u);
  const [minute, hour, dayOfMonth, month, dayOfWeek] = fields;

  if (fields.length !== 5 || !minute || !hour || !dayOfMonth || !month || !dayOfWeek) {
    return Result.fail(
      `Invalid cron expression '${expression}'. Provide five fields: minute hour day-of-month month day-of-week, or a supported alias.`,
    );
  }

  return Result.succeed({ minute, hour, dayOfMonth, month, dayOfWeek });
}

export function tryParseCron(expression: string) {
  return Result.gen(function* () {
    const fields = yield* splitCronFields(expression);

    return {
      fields,
      schedule: {
        minute: yield* parseField(fields.minute, { name: "minute", min: 0, max: 59, names: [] }),
        hour: yield* parseField(fields.hour, { name: "hour", min: 0, max: 23, names: [] }),
        dayOfMonth: yield* parseField(fields.dayOfMonth, {
          name: "day-of-month",
          min: 1,
          max: 31,
          names: [],
        }),
        month: yield* parseField(fields.month, { name: "month", min: 1, max: 12, names: MONTHS }),
        dayOfWeek: yield* parseField(fields.dayOfWeek, {
          name: "day-of-week",
          min: 0,
          max: 7,
          names: CRON_WEEKDAYS,
        }),
      },
    };
  });
}

export function parseCron(expression: string): CronSchedule {
  const parsed = tryParseCron(expression);

  if (Result.isFailure(parsed)) {
    throw new Error(parsed.failure);
  }

  return parsed.success.schedule;
}

function wallTime(formatter: Intl.DateTimeFormat, timestamp: number): Date {
  const parts = formatter.formatToParts(timestamp);
  const value = (name: string) => Number(parts.find((part) => part.type === name)?.value);

  return new Date(
    Date.UTC(value("year"), value("month") - 1, value("day"), value("hour"), value("minute")),
  );
}

function matchesDay(schedule: CronSchedule, wall: Date): boolean {
  const dom = schedule.dayOfMonth.values.has(wall.getUTCDate());
  const dow = schedule.dayOfWeek.values.has(wall.getUTCDay());

  if (schedule.dayOfMonth.restricted && schedule.dayOfWeek.restricted) {
    return dom || dow;
  }

  return dom && dow;
}

function resolveWallTime(formatter: Intl.DateTimeFormat, candidate: number): number | null {
  let first: number | null = null;

  // Sample both sides of a transition, then verify each possible offset against Intl.
  for (const delta of [-DAY_MS, 0, DAY_MS]) {
    const sample = candidate + delta;
    const offset = wallTime(formatter, sample).getTime() - sample;
    const timestamp = candidate - offset;

    if (wallTime(formatter, timestamp).getTime() !== candidate) {
      continue;
    }

    if (first === null || timestamp < first) {
      first = timestamp;
    }
  }

  return first;
}

function* calendarCandidates(schedule: CronSchedule, start: Date, end: Date) {
  const day = new Date(start);
  day.setUTCHours(0, 0, 0, 0);
  const hours = [...schedule.hour.values].sort((left, right) => left - right);
  const minutes = [...schedule.minute.values].sort((left, right) => left - right);

  while (day.getTime() <= end.getTime()) {
    if (!schedule.month.values.has(day.getUTCMonth() + 1)) {
      day.setUTCMonth(day.getUTCMonth() + 1, 1);
      continue;
    }

    const midnight = day.getTime();
    const matches = matchesDay(schedule, day);
    day.setUTCDate(day.getUTCDate() + 1);

    if (!matches) {
      continue;
    }

    for (const hour of hours) {
      for (const minute of minutes) {
        const candidate = midnight + (hour * 60 + minute) * MINUTE_MS;

        if (candidate >= start.getTime() && candidate <= end.getTime()) {
          yield candidate;
        }
      }
    }
  }
}

function zoneFormatter(
  timeZone: string,
  options: Intl.DateTimeFormatOptions = {},
): Intl.DateTimeFormat {
  try {
    return new Intl.DateTimeFormat("en-GB", { ...options, timeZone });
  } catch {
    throw new Error(
      `Invalid time zone '${timeZone}'. Provide an IANA time zone such as 'Asia/Kolkata'.`,
    );
  }
}

export function validateTimeZone(timeZone: string): void {
  zoneFormatter(timeZone);
}

export function validateSchedule(schedule: { cron: string; tz: string }): void {
  parseCron(schedule.cron);
  validateTimeZone(schedule.tz);
}

export function nextFire(expression: string, after: Date, timeZone: string): Date {
  const schedule = parseCron(expression);

  if (!Number.isFinite(after.getTime())) {
    throw new Error("Invalid after date. Provide a valid Date to find the next cron fire.");
  }

  const formatter = zoneFormatter(timeZone, {
    calendar: "gregory",
    numberingSystem: "latn",
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });

  const limit = new Date(after);
  // Gregorian month dates and weekdays repeat every 400 years.
  limit.setUTCFullYear(limit.getUTCFullYear() + 400);

  const start = wallTime(formatter, after.getTime());
  const end = wallTime(formatter, limit.getTime());

  for (const candidate of calendarCandidates(schedule, start, end)) {
    const timestamp = resolveWallTime(formatter, candidate);

    if (timestamp !== null && timestamp > after.getTime() && timestamp <= limit.getTime()) {
      return new Date(timestamp);
    }
  }

  throw new Error("No cron fire found. Choose a schedule with a reachable calendar date.");
}
