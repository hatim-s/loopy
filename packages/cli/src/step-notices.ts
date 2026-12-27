import type { StepNotice } from "@loopy/compiler";

type BundledEffects = Extract<StepNotice, { kind: "bundled_effects" }>;

const LISTED_EFFECTS = 4;

const ACTIONS = {
  network: "network call",
  write: "file write",
  process: "command",
  wait: "wait",
} satisfies Record<BundledEffects["effects"][number]["kind"], string>;

function bundledEffects({ steps, effects }: BundledEffects) {
  const names = steps.map((step) => `"${step}"`).join(", ");
  const subject = steps.length === 1 ? `Step ${names} hides` : `Steps ${names} each hide`;

  const listed = effects
    .slice(0, LISTED_EFFECTS)
    .map(
      ({ kind, file, line, loop }) =>
        `${ACTIONS[kind]}${loop ? " in a loop" : ""} (${file}:${line})`,
    );

  if (effects.length > LISTED_EFFECTS) {
    listed.push(`${effects.length - LISTED_EFFECTS} more`);
  }

  const advice = ["Loopy retries and shows them as one. Give each its own step."];

  if (effects.some((effect) => effect.loop)) {
    advice.push("Use map() for work per item.");
  }

  if (effects.some((effect) => effect.kind === "wait")) {
    advice.push("Use the retry option or sleep() instead of waiting in code.");
  }

  return `${subject} several actions: ${listed.join(", ")}. ${advice.join(" ")}`;
}

/** One line per notice, finding first, because agents often read only the end of the output. */
export function stepNoticeLines(notices: readonly StepNotice[]): string[] {
  return notices.map((notice) =>
    notice.kind === "bundled_effects"
      ? bundledEffects(notice)
      : `Step "${notice.step}" does all of this loopy's work in ${notice.script}. Loopy can't see, retry or time what happens inside a script. If it does several things, give each its own step.`,
  );
}
