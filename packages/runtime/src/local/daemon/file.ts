import { rmSync } from "node:fs";
import { join } from "node:path";
import { decodeJson } from "@loopy/contract";
import { positiveInt } from "@loopy/core";
import { Schema } from "effect";
import { processAlive, readRegularFile, syncDirectory, writeFileAtomically } from "../../os";

const MAX_DAEMON_FILE_BYTES = 16 * 1024;

const daemonFileSchema = Schema.Struct({
  pid: positiveInt,
  port: Schema.Int,
  token: Schema.String,
  startedAt: Schema.String,
});

type DaemonFile = typeof daemonFileSchema.Type;

export function readDaemonFile(home: string): DaemonFile | undefined {
  const bytes = readRegularFile(join(home, "daemon.json"), MAX_DAEMON_FILE_BYTES);

  if (bytes === null) {
    return undefined;
  }

  const record = decodeJson(daemonFileSchema)(bytes.toString("utf8"));

  return processAlive(record.pid) ? record : undefined;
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
    rmSync(join(home, "daemon.json"), { force: true });
    syncDirectory(home);
  }
}

export function daemonUrl(record: Pick<DaemonFile, "port" | "token">): string {
  return `http://127.0.0.1:${record.port}/#token=${record.token}`;
}
