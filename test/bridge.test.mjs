import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { WebSocket } from "ws";
import { runInNewContext } from "node:vm";

test("the built MCP server pairs with a local plugin and routes reads and writes", { timeout: 20_000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), "frame-bridge-mcp-"));
  const client = new Client({ name: "frame-bridge-test", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../dist/server.js", import.meta.url))],
    env: { HOME: home, USERPROFILE: home },
  });
  let ws;
  t.after(async () => {
    ws?.terminate();
    try {
      await client.close();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  await client.connect(transport);
  async function call(name, args = {}) {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, undefined, JSON.stringify(result.content));
    return JSON.parse(result.content[0].text);
  }

  const { port } = await call("status");
  const [description] = await call("tools", { describe: "build_tree" });
  assert.equal(description.args["images?"].type, "object");
  const key = await readFile(join(home, ".frame-bridge", "channel-key"), "utf8");
  const html = await readFile(join(home, ".frame-bridge", "plugin", "ui.html"), "utf8");
  assert(html.includes(key) && html.includes("createFrameBridgeChannel"));
  const browserBundle = await readFile(new URL("../dist/channel-browser.js", import.meta.url), "utf8");
  const browserChannel = runInNewContext(browserBundle + "\n;globalThis.createFrameBridgeChannel", {
    Uint8Array, ArrayBuffer, DataView, TextEncoder, TextDecoder, JSON,
  });

  ws = new WebSocket(`ws://127.0.0.1:${port}`, { origin: "null" });
  const [serverNonce] = await once(ws, "message");
  const clientNonce = randomBytes(16);
  const channel = await browserChannel(key, serverNonce, clientNonce);
  async function exchange(message) {
    const next = once(ws, "message");
    ws.send(message);
    return channel.open((await next)[0]);
  }

  assert.deepEqual(await exchange(clientNonce), { type: "ready" });
  assert.deepEqual(await exchange(await channel.seal({
    type: "hello", pairCode: "ABC-DEF", file: { name: "Test draft", editorType: "figma" },
  })), { type: "welcome", paired: false });

  const pairing = once(ws, "message");
  assert.equal((await call("pair", { code: "ABC-DEF" })).paired.name, "Test draft");
  assert.equal((await channel.open((await pairing)[0])).type, "paired");

  for (const [tool, args, reply] of [
    ["get_selection", {}, { selection: [] }],
    ["build_tree", { tree: { type: "RECTANGLE" } }, { id: "1:1" }],
  ]) {
    const next = once(ws, "message");
    const result = call(tool, args);
    const command = await channel.open((await next)[0]);
    assert.equal(command.cmd, tool);
    if (tool === "build_tree") assert.deepEqual(command.params.tree, args.tree);
    ws.send(await channel.seal({ type: "res", id: command.id, ok: true, result: reply }));
    assert.deepEqual(await result, reply);
  }
});
