#!/usr/bin/env node
// Fallback launcher: the extension normally starts `npx -y figma-frame-bridge` directly (see manifest.json).
// This does the same for clients that run the entry point with node.
import { spawn } from "node:child_process";
const npx = process.platform === "win32" ? "npx.cmd" : "npx";
const child = spawn(npx, ["-y", "figma-frame-bridge@0.3.0", ...process.argv.slice(2)], { stdio: "inherit", shell: process.platform === "win32" });
child.on("exit", (code) => process.exit(code ?? 0));
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => child.kill(sig));
