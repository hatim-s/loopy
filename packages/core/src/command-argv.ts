import type { CommandSpec } from "./executor";
import { COMMAND_PLATFORMS, type CommandFlag, type CommandFlagSpec } from "./graph";
import { isRecord, isString } from "./validation";

/** Graph construction defers checks of reference values until execution resolves them. */
type Deferred<V> = (value: V) => boolean;

type Rendering<V> = {
  style: CommandFlagSpec["style"];
  deferred: Deferred<V>;
  checkSupport: boolean;
};

// BOUNDARY: Flag values come from author modules at build time and from resolved references at execution.
function flagTokens<V>(
  flag: CommandFlag,
  value: V,
  { style, deferred, checkSupport }: Rendering<V>,
): string[] {
  if (value === undefined || (value === false && flag.kind === "boolean") || deferred(value)) {
    return [];
  }

  if (checkSupport && flag.supported === false) {
    throw new Error(
      `Flag '${flag.cli}' is unavailable on this platform. Use sh.exec with a platform-specific alternative.`,
    );
  }

  if (value === true && (flag.kind === "boolean" || flag.optionalValue)) {
    return [flag.cli];
  }

  if (typeof value !== flag.kind || (typeof value === "number" && !Number.isFinite(value))) {
    throw new Error(
      `Flag '${flag.cli}' requires a ${flag.kind} value. Supply the declared flag type.`,
    );
  }

  if (flag.choices && !flag.choices.includes(String(value))) {
    throw new Error(
      `Flag '${flag.cli}' must be one of: ${flag.choices.join(", ")}. Choose an allowed value.`,
    );
  }

  return formatValue(flag, String(value), style);
}

function formatValue(flag: CommandFlag, value: string, style: CommandFlagSpec["style"]): string[] {
  const format = flag.style ?? style;

  if (format === "positional") {
    return [value];
  }

  if (format === "space") {
    return [flag.cli, value];
  }

  return [`${flag.cli}${format === "equals" ? "=" : ""}${value}`];
}

// BOUNDARY: Named flag values must be a record of strings once references resolve.
function namedPairs<V>(flag: CommandFlag, value: V, deferred: Deferred<V>): string[] {
  if (!isRecord(value)) {
    throw new Error(`Flag '${flag.cli}' requires named values. Supply a record of strings.`);
  }

  const tokens: string[] = [];

  for (const [key, item] of Object.entries(value)) {
    if (isString(item)) {
      tokens.push(flag.cli, key, item);
      continue;
    }

    // SAFETY: Named flag records hold values from the same V domain as top-level flags.
    if (deferred(item as V)) {
      continue;
    }

    throw new Error(`Flag '${flag.cli}' requires string values. Supply a record of strings.`);
  }

  return tokens;
}

function renderFlag<V>(flag: CommandFlag, value: V, options: Rendering<V>): string[] {
  if (options.deferred(value)) {
    return [];
  }

  if (flag.pairs) {
    return namedPairs(flag, value, options.deferred);
  }

  if (!flag.repeatable) {
    const tokens = flagTokens(flag, value, options);

    return flag.prefix && tokens.length ? [...flag.prefix, ...tokens] : tokens;
  }

  if (!Array.isArray(value)) {
    throw new Error(`Flag '${flag.cli}' is repeatable. Supply an array of values.`);
  }

  const items: readonly V[] = value;

  if (flag.terminator && !items.length) {
    throw new Error(`Flag '${flag.cli}' requires arguments. Supply a nonempty array of strings.`);
  }

  const itemFlag: CommandFlag = flag.terminator ? { ...flag, style: "positional" } : flag;
  const tokens = items.flatMap((item) => flagTokens(itemFlag, item, options));

  return flag.terminator ? [flag.cli, ...tokens, flag.terminator] : tokens;
}

function renderFlags<V>(
  spec: CommandFlagSpec | null,
  values: Readonly<Record<string, V>>,
  deferred: Deferred<V>,
  checkSupport = true,
) {
  const allowed = spec?.flags ?? {};

  for (const name of Object.keys(values)) {
    if (!Object.hasOwn(allowed, name)) {
      throw new Error(
        `Unknown flag '${name}'. Use an allowed flag: ${Object.keys(allowed).join(", ") || "none"}.`,
      );
    }
  }

  const before: string[] = [];
  const after: string[] = [];
  const options = { style: spec?.style ?? "space", deferred, checkSupport };
  const selected: [CommandFlag, V][] = [];

  // A stable sort preserves declaration order for flags with equal priority.
  for (const name of Object.keys(allowed)) {
    const value = values[name];
    const flag = allowed[name];

    if (value !== undefined && flag) {
      selected.push([flag, value]);
    }
  }

  selected.sort(([a], [b]) => (a.order ?? 0) - (b.order ?? 0));

  for (const [flag, value] of selected) {
    const position = flag.position ?? (spec?.flagsAfterPositionals ? "after" : "before");
    const target = position === "after" ? after : before;
    target.push(...renderFlag(flag, value, options));
  }

  return { before, after };
}

/**
 * Rejects unknown flags and invalid literal values while a graph is built. Flag support depends on
 * the executing host, so only rendering at execution rejects an unsupported flag.
 */
export function checkCommandFlags<V>(
  spec: CommandFlagSpec,
  flags: Readonly<Record<string, V>>,
  deferred: Deferred<V>,
): void {
  renderFlags(spec, flags, deferred, false);
}

export function renderCommand(spec: CommandSpec, platform: string): [string, ...string[]] {
  const [program, ...operands] = spec.argv;
  const host = COMMAND_PLATFORMS.find((candidate) => candidate === platform);
  const variant = host === undefined ? undefined : spec.variants[host];
  const schema = variant?.flagSpec ?? spec.flagSpec;
  const flags = variant ? { ...spec.flags, ...variant.preset } : spec.flags;
  const { before, after } = renderFlags(schema, flags, () => false);
  const separator = schema?.positionalSeparator && operands.length ? ["--"] : [];

  return [
    variant?.program ?? program,
    ...(schema?.path ?? []),
    ...before,
    ...separator,
    ...operands,
    ...after,
  ];
}
