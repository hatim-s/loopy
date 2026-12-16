import { chmodSync, fchmodSync, mkdirSync, openSync } from "node:fs";
import { dirname, join } from "node:path";

/** Autostart and the installed service both append daemon output here. */
export function daemonLogPath(home: string): string {
  return join(home, "logs", "daemon.log");
}

/**
 * Opens the daemon log for appending. The log can hold run errors and paths, so its directory
 * and file stay private to the user even when an older version created them. The caller closes
 * the descriptor once a child has inherited it.
 */
export function openDaemonLog(home: string): number {
  const path = daemonLogPath(home);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  chmodSync(dirname(path), 0o700);
  const fd = openSync(path, "a", 0o600);
  fchmodSync(fd, 0o600);

  return fd;
}
