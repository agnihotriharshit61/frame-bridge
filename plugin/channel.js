// Shared by the local Node server and the Figma plugin UI.
export async function createChannel(keyHex, serverNonce, clientNonce, server, crypto = globalThis.crypto) {
  if (!/^[0-9a-f]{64}$/.test(keyHex) || serverNonce.length !== 16 || clientNonce.length !== 16) {
    throw new Error("Invalid Frame Bridge channel parameters");
  }
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const salt = new Uint8Array(32);
  salt.set(serverNonce);
  salt.set(clientNonce, 16);
  const material = await crypto.subtle.importKey(
    "raw", Uint8Array.from(keyHex.match(/../g), (byte) => parseInt(byte, 16)), "HKDF", false, ["deriveKey"],
  );
  const key = await crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt, info: encoder.encode("Frame Bridge v2") },
    material, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"],
  );
  let sent = 0;
  let received = 0;
  function nonce(fromServer, sequence) {
    if (sequence > 0xffffffff) throw new Error("Frame Bridge channel exhausted");
    const iv = new Uint8Array(12);
    iv[0] = fromServer ? 1 : 0;
    new DataView(iv.buffer).setUint32(8, sequence);
    return iv;
  }
  return {
    async seal(message) {
      return crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce(server, sent++) }, key, encoder.encode(JSON.stringify(message)));
    },
    async open(payload) {
      const data = await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce(!server, received) }, key, payload);
      received++;
      return JSON.parse(decoder.decode(data));
    },
  };
}
