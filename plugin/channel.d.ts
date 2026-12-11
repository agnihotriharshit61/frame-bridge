export function createChannel(
  keyHex: string, serverNonce: Uint8Array, clientNonce: Uint8Array, server: boolean,
  crypto?: typeof globalThis.crypto,
): Promise<{
  seal(message: unknown): Promise<ArrayBuffer>;
  open(payload: Uint8Array | ArrayBuffer): Promise<unknown>;
}>;
