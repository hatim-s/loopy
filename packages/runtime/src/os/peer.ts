import type { Serializable } from "node:child_process";
import { dirname } from "node:path";

// Only this process and its trusted child hold the channel. Author processes get fresh stdio.
export function spawnPeer(
  entry: string,
  env: NodeJS.ProcessEnv,
  receive: (message: Serializable) => void,
  disconnected: () => void,
) {
  return Bun.spawn([process.execPath, "--no-env-file", entry], {
    cwd: dirname(entry),
    env,
    detached: true,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    ipc: receive,
    onDisconnect: disconnected,
  });
}
