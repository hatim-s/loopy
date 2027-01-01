import { rmSync } from "node:fs";
import { join } from "node:path";
import { decodeJson } from "@loopy/contract";
import { positiveInt } from "@loopy/core";
import { Schema } from "effect";
import { probePidLock, readRegularFile, syncDirectory, writeFileAtomically } from "../../os";

const MAX_DAEMON_FILE_BYTES = 16 * 1024;

const daemonFileSchema = Schema.Struct({
  pid: positiveInt,
  port: Schema.Int,
  token: Schema.String,
  startedAt: Schema.String,
  // Daemons before the version handshake wrote no version. A CLI treats that as a mismatch.
  version: Schema.optional(Schema.String),
});

export type DaemonFile = typeof daemonFileSchema.Type;

const decodeDaemonFile = decodeJson(daemonFileSchema);

function readRecord(home: string): DaemonFile | undefined {
  const bytes = readRegularFile(join(home, "daemon.json"), MAX_DAEMON_FILE_BYTES);

  return bytes === null ? undefined : decodeDaemonFile(bytes.toString("utf8"));
}

function removeRecord(home: string) {
  rmSync(join(home, "daemon.json"), { force: true });
  syncDirectory(home);
}

/**
 * The published daemon for this home, or undefined. A crashed daemon leaves its record behind
 * and its PID can be reused, so the record counts only while that PID holds the home lock.
 * A record no daemon holds is removed under the lock, so a daemon starting meanwhile keeps its own.
 */
export function readDaemonFile(home: string): DaemonFile | undefined {
  const record = readRecord(home);

  if (record === undefined) {
    return undefined;
  }

  const lock = probePidLock(join(home, "daemon.lock"), () => removeRecord(home));

  return lock.kind === "held" && lock.pid === record.pid ? record : undefined;
}

export function writeDaemonFile(home: string, record: DaemonFile): void {
  writeFileAtomically(join(home, "daemon.json"), `${JSON.stringify(record)}\n`, 0o600);
}

export function removeDaemonFile(home: string, token: string): void {
  let current: DaemonFile | undefined;

  try {
    current = readDaemonFile(home);
  } catch {
    return;
  }

  if (current?.token === token) {
    removeRecord(home);
  }
}

export function daemonUrl(record: Pick<DaemonFile, "port" | "token">): string {
  return `http://127.0.0.1:${record.port}/#token=${record.token}`;
}
