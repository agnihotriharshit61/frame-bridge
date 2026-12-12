// Figma's sandbox provides getRandomValues but may omit SubtleCrypto.
import { gcm } from "@noble/ciphers/aes.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { createChannel } from "./channel.js";

const fallback = {
  subtle: {
    importKey: (_format, bytes) => bytes,
    deriveKey: ({ salt, info }, material) => hkdf(sha256, material, salt, info, 32),
    encrypt: ({ iv }, key, data) => gcm(key, iv).encrypt(data),
    decrypt: ({ iv }, key, data) => gcm(key, iv).decrypt(new Uint8Array(data)),
  },
};

globalThis.createFrameBridgeChannel = (key, serverNonce, clientNonce) =>
  createChannel(key, serverNonce, clientNonce, false, globalThis.crypto?.subtle ? globalThis.crypto : fallback);
