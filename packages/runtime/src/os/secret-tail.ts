/**
 * One character of a secret and every way it can appear in captured text. Authors can nest JSON
 * inside JSON strings to any depth, so `"`, `\` and control characters may sit behind any number
 * of backslashes.
 */
export type Unit =
  | { kind: "literal"; char: string }
  | { kind: "quote" }
  | { kind: "backslash" }
  | { kind: "control"; raw: string; escape: string };

// Knuth-Morris-Pratt keeps just the longest unfinished prefix. Repeated text in a long
// cookie would otherwise start a separate match at nearly every character.
function literalTail(value: string) {
  const prefixes = new Uint32Array(value.length);

  function extend(previous: number, char: string) {
    let length = previous;

    while (length > 0 && value[length] !== char) {
      length = prefixes[length - 1] ?? 0;
    }

    return value[length] === char ? length + 1 : 0;
  }

  for (let i = 1; i < value.length; i++) {
    prefixes[i] = extend(prefixes[i - 1] ?? 0, value.charAt(i));
  }

  let matched = 0;
  let position = 0;

  return (text: string) => {
    for (let i = 0; i < text.length; i++) {
      matched = extend(matched, text.charAt(i));

      if (matched === value.length) {
        matched = prefixes[matched - 1] ?? 0;
      }
    }

    position += text.length;

    return position - matched;
  };
}

type Phase = { kind: "start" } | { kind: "escaped" } | { kind: "letters"; read: number };

type Thread = { index: number; phase: Phase; start: number };

const START: Phase = { kind: "start" };

const ESCAPED: Phase = { kind: "escaped" };

const samePhase = (a: Phase, b: Phase) =>
  a.kind === b.kind && (a.kind !== "letters" || (b.kind === "letters" && a.read === b.read));

function controlPhase(
  unit: Extract<Unit, { kind: "control" }>,
  phase: Phase,
  char: string,
): Phase | "done" | undefined {
  if (phase.kind === "start" && char === unit.raw) {
    return "done";
  }

  if (phase.kind !== "letters" && char === "\\") {
    return ESCAPED;
  }

  const read = phase.kind === "letters" ? phase.read : 0;

  if (phase.kind !== "start" && char === unit.escape[read]) {
    return read + 1 === unit.escape.length ? "done" : { kind: "letters", read: read + 1 };
  }

  return undefined;
}

function advance(secret: Unit[], { index, phase, start }: Thread, char: string): Thread[] {
  const unit = secret[index];
  const next = (to: number, at = START) => ({ index: to, phase: at, start });

  switch (unit?.kind) {
    case undefined:
      return [];
    case "literal":
      return char === unit.char ? [next(index + 1)] : [];
    case "quote":
      return char === "\\" ? [next(index, ESCAPED)] : char === '"' ? [next(index + 1)] : [];
    case "backslash":
      // A run of backslashes may end the unit at any length, so both continuations stay open.
      return char === "\\" ? [next(index, ESCAPED), next(index + 1)] : [];
    case "control": {
      const moved = controlPhase(unit, phase, char);

      return moved === undefined ? [] : [moved === "done" ? next(index + 1) : next(index, moved)];
    }
  }
}

/**
 * Earliest offset from which the text is a cut-off encoding of the secret, at any escape depth.
 * Threads are simulated together instead of compiled into one nested regex, whose depth would
 * grow with the secret length.
 */
export function secretTail(secret: Unit[]) {
  if (secret.every((unit) => unit.kind === "literal")) {
    return literalTail(secret.map((unit) => unit.char).join(""));
  }

  let threads: Thread[] = [];
  let position = 0;

  return (text: string): number => {
    for (const char of text) {
      const opened = advance(secret, { index: 0, phase: START, start: position }, char);
      position += char.length;

      if (threads.length === 0 && opened.length === 0) {
        continue;
      }

      const moves = [...threads.flatMap((thread) => advance(secret, thread, char)), ...opened];
      threads = [];

      for (const moved of moves) {
        if (moved.index === secret.length) {
          continue;
        }

        const same = threads.find(
          (thread) => thread.index === moved.index && samePhase(thread.phase, moved.phase),
        );

        // Earlier starts win because they mask the longer cut-off tail.
        if (!same) {
          threads.push(moved);
        }
      }
    }

    return Math.min(position, ...threads.map((thread) => thread.start));
  };
}
