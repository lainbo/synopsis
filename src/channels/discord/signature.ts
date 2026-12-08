const cachedPublicKeys = new Map<string, CryptoKey>();

export async function verifyDiscordInteractionSignature(
  publicKeyHex: string,
  signatureHex: string,
  timestamp: string,
  rawBody: string
): Promise<boolean> {
  if (
    !/^[0-9a-fA-F]{64}$/.test(publicKeyHex) ||
    !/^[0-9a-fA-F]{128}$/.test(signatureHex) ||
    !timestamp
  ) {
    return false;
  }

  try {
    const normalizedKey = publicKeyHex.toLowerCase();
    let cryptoKey = cachedPublicKeys.get(normalizedKey);
    if (!cryptoKey) {
      cryptoKey = await crypto.subtle.importKey(
        "raw",
        hexToBytes(normalizedKey),
        { name: "Ed25519" },
        false,
        ["verify"]
      );
      cachedPublicKeys.set(normalizedKey, cryptoKey);
    }

    const message = new TextEncoder().encode(timestamp + rawBody);
    return await crypto.subtle.verify(
      { name: "Ed25519" },
      cryptoKey,
      hexToBytes(signatureHex),
      message
    );
  } catch {
    return false;
  }
}

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}
