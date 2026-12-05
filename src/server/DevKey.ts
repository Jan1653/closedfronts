import { createHash, timingSafeEqual } from "crypto";

// SHA-256 (hex) of the passphrase, from the server's environment only. It is
// never sent to a client and never part of the client bundle. Unset = off.
function expectedHash(): Buffer | null {
  const hex = (process.env.DEV_PANEL_HASH ?? "").trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hex)) return null;
  return Buffer.from(hex, "hex");
}

export function devKeyValid(key: unknown): boolean {
  const expected = expectedHash();
  if (expected === null) return false;
  if (typeof key !== "string" || key.length === 0 || key.length > 200) {
    return false;
  }
  const actual = createHash("sha256").update(key, "utf8").digest();
  return timingSafeEqual(actual, expected);
}
