import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createChannel } from "../plugin/channel.js";

test("both endpoints exchange messages in order with an installation key", async () => {
  const key = randomBytes(32).toString("hex");
  const serverNonce = randomBytes(16);
  const clientNonce = randomBytes(16);
  const server = await createChannel(key, serverNonce, clientNonce, true);
  const client = await createChannel(key, serverNonce, clientNonce, false);

  assert.deepEqual(await server.open(await client.seal({ type: "hello" })), { type: "hello" });
  const reply = await server.seal({ type: "welcome" });
  assert.deepEqual(await client.open(reply), { type: "welcome" });
  await assert.rejects(client.open(reply));
});

test("messages authenticate the peer and belong to just one connection", async () => {
  const key = randomBytes(32).toString("hex");
  const serverNonce = randomBytes(16);
  const clientNonce = randomBytes(16);
  const server = await createChannel(key, serverNonce, clientNonce, true);
  const client = await createChannel(key, serverNonce, clientNonce, false);
  const wrongKey = await createChannel(randomBytes(32).toString("hex"), serverNonce, clientNonce, true);
  const wrongConnection = await createChannel(key, serverNonce, randomBytes(16), true);
  const payload = await client.seal({ type: "hello" });

  await assert.rejects(wrongKey.open(payload));
  await assert.rejects(wrongConnection.open(payload));
  assert.deepEqual(await server.open(payload), { type: "hello" });
});
