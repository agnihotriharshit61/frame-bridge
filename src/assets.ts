import { constants } from "node:fs";
import { open, unlink } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import { resolveRead } from "./paths.ts";

const IMAGE_BUDGET = 64 * 1024 * 1024;
const REMOTE_TIMEOUT_MS = 30_000;

const sizeError = () => new Error("Image imports exceed the batch byte limit");

async function readBytes(chunks: AsyncIterable<Uint8Array>, limit: number) {
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of chunks) {
    size += chunk.byteLength;
    if (size > limit) throw sizeError();
    parts.push(chunk);
  }
  return Buffer.concat(parts, size);
}

async function readRemoteImage(url: string, limit: number, signal: AbortSignal) {
  const response = await fetch(url, { signal });
  if (!response.ok || !response.body || Number(response.headers.get("content-length")) > limit) {
    await response.body?.cancel();
    if (!response.ok) throw new Error(`Image download failed with HTTP ${response.status}`);
    if (!response.body) throw new Error("Image download returned no body");
    throw sizeError();
  }
  return readBytes(response.body, limit);
}

async function readLocalImage(path: string, limit: number) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new Error("Image imports require a regular file");
    if (info.size > limit) throw sizeError();
    return await readBytes(file.createReadStream({ autoClose: false }), limit);
  } finally {
    await file.close();
  }
}

// Return name → base64 with a single byte budget for remote, inline and local images.
export async function loadImages(images: Record<string, string> | undefined, baseDir: string, limit = IMAGE_BUDGET) {
  const out: Record<string, string> = Object.create(null);
  const signal = AbortSignal.timeout(REMOTE_TIMEOUT_MS);
  let remaining = limit;
  for (const [key, ref] of Object.entries(images ?? {})) {
    if (ref.startsWith("data:")) {
      const comma = ref.indexOf(",");
      if (comma === -1) throw new Error("Image data URI is missing its payload");
      const base64 = ref.slice(comma + 1);
      // Account for encoded bytes as well as decoded bytes. Malformed or
      // whitespace-heavy strings must still fit within the WebSocket budget.
      remaining -= Math.ceil(base64.length * 3 / 4);
      if (remaining < 0) throw sizeError();
      out[key] = base64;
      continue;
    }
    const bytes = /^https?:\/\//.test(ref)
      ? await readRemoteImage(ref, remaining, signal)
      : await readLocalImage(resolveRead(ref, baseDir, homedir()), remaining);
    remaining -= bytes.length;
    out[key] = bytes.toString("base64");
  }
  return out;
}

export async function saveUniqueAsset(folder: string, name: string, extension: string, contents: Uint8Array) {
  // Windows reserves these stems even when followed by a file extension.
  const stem = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(name) ? `_${name}` : name;
  for (let suffix = 1; suffix <= 10_000; suffix++) {
    const path = join(folder, `${stem}${suffix === 1 ? "" : "-" + suffix}.${extension}`);
    let file;
    try {
      file = await open(path, "wx");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
    try {
      try {
        await file.writeFile(contents);
      } finally {
        await file.close();
      }
    } catch (error) {
      await unlink(path).catch(() => {});
      throw error;
    }
    return path;
  }
  throw new Error(`Could not find an unused export name for ${stem}.${extension}`);
}
