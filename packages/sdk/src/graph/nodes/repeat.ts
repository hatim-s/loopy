import { currentBuilder } from "../builder";
import type { Condition, Ref } from "../ref";
import { refuse } from "../validate";
import { branch, fail } from "./control";

// Each turn expands to a separate branch. Keep the graph depth bounded at compile time.
const MAX_TURNS = 16;

/** Run at least one turn, passing its value to the next turn until done. */
export function repeatUntil<T>(
  initial: Ref<T>,
  options: {
    maxTurns: number;
    step: (previous: Ref<T>) => { value: Ref<T>; done: Condition };
  },
): Ref<T> {
  const { maxTurns, step } = options;

  if (!Number.isSafeInteger(maxTurns) || maxTurns < 1 || maxTurns > MAX_TURNS) {
    refuse("invalid_size", `Set maxTurns to a whole number between 1 and ${MAX_TURNS}.`);
  }

  function turn(previous: Ref<T>, index: number): Ref<T> {
    const { value, done } = currentBuilder().expand(`turn-${index}`, () => step(previous));

    return branch(done, {
      yes: () => value,
      no: () =>
        index === maxTurns
          ? fail(`Reached the turn limit (${maxTurns}). Inspect the last step before retrying.`)
          : turn(value, index + 1),
    });
  }

  return turn(initial, 1);
}
