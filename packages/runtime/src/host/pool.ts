import type { RunRecord } from "@loopy/core";
import { Effect, Exit, Fiber, type Scope } from "effect";

export class ActivationPool<E> {
  private readonly pending = new Map<string, Fiber.Fiber<boolean, E>>();

  constructor(
    private readonly concurrency: number,
    private readonly activate: (run: RunRecord) => Effect.Effect<boolean, E>,
    private readonly progressed: () => void,
  ) {}

  start(run: RunRecord): Effect.Effect<void, never, Scope.Scope> {
    return Effect.gen({ self: this }, function* () {
      if (this.pending.has(run.id) || this.full) {
        return;
      }

      const fiber = yield* this.activate(run).pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            this.pending.delete(run.id);

            if (Exit.isSuccess(exit) && exit.value) {
              this.progressed();
            }
          }),
        ),
        Effect.forkScoped({ startImmediately: false }),
      );

      this.pending.set(run.id, fiber);
    });
  }

  get active() {
    return this.pending.size;
  }

  get full() {
    return this.active >= this.concurrency;
  }

  // Each activation reports its own failures. Draining only has to wait for cleanup.
  drain() {
    return Effect.forEach([...this.pending.values()], Fiber.await, {
      concurrency: "unbounded",
      discard: true,
    });
  }

  /** Interrupts every activation and waits for its finalizers, which stop workers and release leases. */
  interruptAll() {
    return Fiber.interruptAll([...this.pending.values()]);
  }
}
