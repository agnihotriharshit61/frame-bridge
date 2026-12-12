import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { loadImages, saveUniqueAsset } from "./assets.ts";

test("remote images validate the response and enforce the batch byte budget", async (t) => {
  const mocked = t.mock.method(globalThis, "fetch", async () => new Response("abcd"));
  const images = await loadImages({ image: "https://example.com/image.png" }, "", 4);
  assert.equal(images.image, Buffer.from("abcd").toString("base64"));
  assert(mocked.mock.calls[0].arguments[1]?.signal instanceof AbortSignal);

  await assert.rejects(
    loadImages({ inline: "data:image/png;base64,YQ==", remote: "https://example.com/image.png" }, "", 4),
    /Image imports exceed/,
  );

  mocked.mock.mockImplementation(async () => new Response("missing", { status: 404 }));
  await assert.rejects(loadImages({ image: "https://example.com/image.png" }, ""), /HTTP 404/);
});

test("local image imports share the batch byte budget", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "frame-bridge-images-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  await writeFile(join(folder, "image.png"), "abcd");
  const images = await loadImages({ image: "image.png" }, folder, 4);
  assert.equal(images.image, Buffer.from("abcd").toString("base64"));
  await assert.rejects(loadImages({ image: "image.png" }, folder, 3), /Image imports exceed/);
});

test("simultaneous exports preserve existing files and report separate paths", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "frame-bridge-exports-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  await writeFile(join(folder, "icon.png"), "existing");

  const exported = await Promise.all([
    saveUniqueAsset(folder, "icon", "png", Buffer.from("first")),
    saveUniqueAsset(folder, "icon", "png", Buffer.from("second")),
  ]);

  assert.deepEqual(exported.map((file) => basename(file)).sort(), ["icon-2.png", "icon-3.png"]);
  assert.deepEqual(await Promise.all(exported.map((file) => readFile(file, "utf8"))), ["first", "second"]);
  assert.equal(await readFile(join(folder, "icon.png"), "utf8"), "existing");
});
