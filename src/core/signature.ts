import { createHmac, timingSafeEqual } from "node:crypto";

const PREFIX = "sha256=";

/** GitHub 的 HMAC 十六进制摘要格式："sha256=<hex>"。见 docs/research §C2。 */
export function computeSignature(secret: string, body: Uint8Array): string {
  return PREFIX + createHmac("sha256", secret).update(body).digest("hex");
}

/**
 * 用常量时间比较 X-Hub-Signature-256 头与原始 body 字节。
 * 头缺失、前缀不对、长度不匹配一律返回 false——长度不等时先返回，避免 timingSafeEqual 抛错。
 * 只接受 SHA-256 变体；旧版 X-Hub-Signature（SHA-1）头被忽略。
 */
export function verifySignature(secret: string, body: Uint8Array, header: string | null | undefined): boolean {
  if (!header) return false;
  const expected = computeSignature(secret, body);
  const given = Buffer.from(header, "utf8");
  const want = Buffer.from(expected, "utf8");
  if (given.length !== want.length) return false;
  return timingSafeEqual(given, want);
}
