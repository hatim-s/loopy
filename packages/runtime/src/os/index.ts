export { CommandExecutionError, type ResolvedCommand } from "./command-error";

export { acquireFileLock } from "./file-lock";

export {
  canonicalPath,
  processAlive,
  publishExclusive,
  readRegularFile,
  syncDirectory,
  writeFileAtomically,
} from "./fs";

export { spawnPeer } from "./peer";

export { probePidLock, tryPidLock } from "./pid-lock";

export { executeLocalCommand } from "./process";

export { withBundleSandbox } from "./sandbox/bundle";

export { ProcessFilesystemError, ScratchCleanupError } from "./sandbox/io";

export { workspaceRefusal } from "./sandbox/workspace";

export { privateDirectoryExists, restrictPrivateFile } from "./secret-file";

export { type SecretKeyring } from "./secret-keyring";

export { redactValue, secretRedactor } from "./secret-redactor";

export { SECRETS_LOCK_FILE, SecretStore } from "./secrets";

export {
  aborted,
  type CapturedStream,
  type CaptureOutput,
  KILL_GRACE_MS,
  spawnCaptured,
} from "./spawn";
