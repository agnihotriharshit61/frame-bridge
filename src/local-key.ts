import { createHmac, randomBytes } from "node:crypto";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const dataDir = join(homedir(), ".frame-bridge");

export function loadLocalKey() {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") chmodSync(dataDir, 0o700);
  const file = join(dataDir, "channel-key");
  try {
    return readKey(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const temp = mkdtempSync(join(dataDir, ".channel-"));
  try {
    const candidate = join(temp, "key");
    writeFileSync(candidate, randomBytes(32).toString("hex"), { mode: 0o600 });
    try {
      linkSync(candidate, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    return readKey(file);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function readKey(file: string) {
  const key = readFileSync(file, "utf8");
  if (!/^[0-9a-f]{64}$/.test(key)) throw new Error("Invalid Frame Bridge installation key");
  return key;
}

export function pairingToken(key: string) {
  return createHmac("sha256", Buffer.from(key, "hex")).update("Frame Bridge pairing v2").digest("hex");
}
