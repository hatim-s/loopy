import { homedir } from "node:os";
import { join } from "node:path";

export const LAUNCHD_LABEL = "com.loopy.daemon";

export const SYSTEMD_UNIT = "loopy-daemon.service";

export const launchdFile = (home: string) =>
  join(home, "Library/LaunchAgents", `${LAUNCHD_LABEL}.plist`);

export const systemdFile = (home: string) => join(home, ".config/systemd/user", SYSTEMD_UNIT);

export function daemonServiceFile(
  userHome = homedir(),
  platform: NodeJS.Platform = process.platform,
): string | null {
  switch (platform) {
    case "darwin":
      return launchdFile(userHome);
    case "linux":
      return systemdFile(userHome);
    default:
      return null;
  }
}
