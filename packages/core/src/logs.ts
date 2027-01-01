import type { AttemptLog } from "./executor";
import { MAX_LOG_BYTES, outputBytes } from "./json";
import { isString } from "./validation";

const MIN_RECORD_BYTES = 64;

/** One ordered prefix for the command, parser and cleanup that share an attempt. */
export class LogBuffer {
  readonly records: AttemptLog[] = [];
  private remaining = MAX_LOG_BYTES;

  get full() {
    return this.remaining < MIN_RECORD_BYTES;
  }

  // A stream of chunks can reserve the final record for its own truncation marker.
  tryAppend(log: AttemptLog, reserve = 0): boolean {
    if (this.full) {
      return false;
    }

    const size = outputBytes(log);

    if (size + reserve > this.remaining) {
      return false;
    }

    this.records.push(log);
    this.remaining -= size;

    return true;
  }

  /** Returns true only for records safe to publish live without modification. */
  append(log: AttemptLog): boolean {
    if (this.tryAppend(log)) {
      return true;
    }

    if (!this.full) {
      let length = Math.floor(this.remaining / 8);
      const message = log.message.slice(0, Math.min(128, length));
      const raw = isString(log.data) ? log.data : JSON.stringify(log.data);

      while (
        !this.tryAppend({ message, data: `${raw.slice(0, length)} [truncated]` }) &&
        length > 0
      ) {
        length = Math.floor(length / 2);
      }

      this.remaining = 0;
    }

    return false;
  }
}

export function limitLogs(logs: AttemptLog[]): AttemptLog[] {
  const buffer = new LogBuffer();

  for (const log of logs) {
    if (!buffer.append(log)) {
      break;
    }
  }

  return buffer.records;
}
