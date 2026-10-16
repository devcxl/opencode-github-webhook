import { createHmac, timingSafeEqual } from "node:crypto";

const PREFIX = "sha256=";

/** GitHub's HMAC hex digest format: "sha256=<hex>". See docs/research §C2. */
export function computeSignature(secret: string, body: Uint8Array): string {
  return PREFIX + createHmac("sha256", secret).update(body).digest("hex");
}

/**
 * Constant-time check of the X-Hub-Signature-256 header against the raw body bytes.
 * Returns false for a missing header, a wrong prefix, or a length mismatch.
 * We only accept the SHA-256 variant; the legacy X-Hub-Signature (SHA-1) header is ignored.
 */
export function verifySignature(secret: string, body: Uint8Array, header: string | null | undefined): boolean {
  if (!header) return false;
  const expected = computeSignature(secret, body);
  const given = Buffer.from(header, "utf8");
  const want = Buffer.from(expected, "utf8");
  if (given.length !== want.length) return false;
  return timingSafeEqual(given, want);
}
