import { homedir } from "node:os";
import { join } from "node:path";

/**
 * The file `loopy daemon install` writes, or null where no user service manager is supported.
 * It mirrors the paths in daemon/managers.ts; a runtime test installs through each manager to keep them equal.
 */
export function daemonServiceFile(
  userHome = homedir(),
  platform: NodeJS.Platform = process.platform,
): string | null {
  switch (platform) {
    case "darwin":
      return join(userHome, "Library/LaunchAgents/com.loopy.daemon.plist");
    case "linux":
      return join(userHome, ".config/systemd/user/loopy-daemon.service");
    default:
      return null;
  }
}
