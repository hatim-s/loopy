import { isRecord, isString, type Json } from "@loopy/core";
import { secretTail, type Unit } from "./secret-tail";

const REDACTED = "[redacted]";

function units(secret: string): Unit[] {
  return [...secret].map((char): Unit => {
    if (char === '"') {
      return { kind: "quote" };
    }

    if (char === "\\") {
      return { kind: "backslash" };
    }

    const escaped = JSON.stringify(char).slice(1, -1);

    return escaped === char
      ? { kind: "literal", char }
      : { kind: "control", raw: char, escape: escaped.slice(1) };
  });
}

const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function unitPattern(unit: Unit): string {
  switch (unit.kind) {
    case "literal":
      return literal(unit.char);
    case "quote":
      return '\\\\*"';
    case "backslash":
      return "\\\\+";
    case "control":
      return `(?:${literal(unit.raw)}|\\\\+${unit.escape})`;
  }
}

function safeCut(text: string, cut: number, pattern: RegExp | undefined): number {
  if (!pattern || cut === 0 || cut === text.length) {
    return cut;
  }

  // An unfinished match can start within a complete one. Keep the complete match together.
  for (const match of text.matchAll(pattern)) {
    if (match.index >= cut) {
      break;
    }

    if (match.index + match[0].length > cut) {
      return match.index;
    }
  }

  return cut;
}

function makeRedactor(values: string[]) {
  const secrets = [...new Set(values)]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
    .map(units);

  const pattern = secrets.length
    ? new RegExp(secrets.map((secret) => secret.map(unitPattern).join("")).join("|"), "g")
    : undefined;

  const replace = (text: string) => (pattern ? text.replace(pattern, REDACTED) : text);

  const redact = (text: string, truncated = false): string => {
    const tail = truncated
      ? Math.min(text.length, ...secrets.map((secret) => secretTail(secret)(text)))
      : text.length;

    const cut = safeCut(text, tail, pattern);
    const head = replace(text.slice(0, cut));

    return cut < text.length ? `${head}${REDACTED}` : head;
  };

  return Object.assign(redact, {
    stream(maxPendingChars: number) {
      const tails = secrets.map(secretTail);
      let pending = "";
      let offset = 0;
      let ended = false;

      return {
        push(text: string): string {
          if (ended || !text) {
            return "";
          }

          if (!pattern) {
            return text;
          }

          pending += text;
          const tail = Math.min(offset + pending.length, ...tails.map((scan) => scan(text)));
          const cut = safeCut(pending, tail - offset, pattern);
          const ready = replace(pending.slice(0, cut));
          pending = pending.slice(cut);
          offset += cut;

          // A partial match can contain arbitrarily many escapes. Mask it and stop this stream
          // before its unresolved tail exceeds the log budget.
          if (pending.length > maxPendingChars) {
            ended = true;
            pending = "";

            return `${ready}${REDACTED} [truncated]`;
          }

          return ready;
        },
        finish(partial: boolean): string {
          const ready = redact(pending, partial);
          pending = "";
          ended = true;

          return ready;
        },
      };
    },
  });
}

// Only the matcher is shared. Each call to stream still owns its decoder state.
const plain = makeRedactor([]);

/**
 * Masks every secret at any JSON escape depth. Truncated output also masks a secret prefix at the
 * stream boundary, since a killed process can stop mid-write.
 */
export function secretRedactor(values: string[]) {
  return values.length === 0 ? plain : makeRedactor(values);
}

export function redactValue(input: Json, redact: (text: string) => string): Json {
  // The decoder just built this tree. Avoid copying every object when there is nothing to mask.
  if (redact === plain) {
    return input;
  }

  if (isString(input)) {
    return redact(input);
  }

  if (Array.isArray(input)) {
    return input.map((item) => redactValue(item, redact));
  }

  if (isRecord(input)) {
    return Object.fromEntries(
      Object.entries(input).map(([key, item]) => [redact(key), redactValue(item, redact)]),
    );
  }

  return input;
}
