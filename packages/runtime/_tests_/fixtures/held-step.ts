import { randomUUID } from "node:crypto";
import { until } from "./wait";

/**
 * A step program that runs `setup`, starts a background child, writes `held`, then runs until
 * something stops it. A sandbox may give the step its own PID namespace, so the PID the step
 * sees is not the host's. Tests find the step and its child by a unique marker in their command
 * lines instead.
 */
export function heldStep(setup = "") {
  const marker = `held-step-${randomUUID()}`;
  const child = `/* ${marker} */ setInterval(() => {}, 1000);`;

  return {
    marker,
    program: `/* ${marker} */ ${setup} Bun.spawn([process.execPath, "-e", ${JSON.stringify(child)}]); await Bun.write("held", "held"); setInterval(() => {}, 1000);`,
  };
}

/** Host PIDs whose command line carries the marker. */
export function markedProcesses(marker: string) {
  const found = Bun.spawnSync(["pgrep", "-f", marker]);

  return found.stdout.toString().split("\n").filter(Boolean).map(Number);
}

export function waitForMarkedExit(marker: string) {
  return until(
    `every process marked ${marker} to exit`,
    () => markedProcesses(marker).length === 0,
  );
}
