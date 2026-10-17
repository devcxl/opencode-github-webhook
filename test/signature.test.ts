import { describe, expect, test } from "bun:test";
import { computeSignature, verifySignature } from "../src/core/signature.ts";

// 三项都取自 GitHub 官方文档的示例：secret、body 与对应的签名值。
const SECRET = "It's a Secret to Everybody";
const BODY = new TextEncoder().encode("Hello, World!");
const VECTOR = "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17";

describe("GitHub webhook signature (docs/research §C2)", () => {
  test("reproduces the official test vector", () => {
    expect(computeSignature(SECRET, BODY)).toBe(VECTOR);
    expect(verifySignature(SECRET, BODY, VECTOR)).toBe(true);
  });

  test("rejects a tampered body", () => {
    const tampered = new TextEncoder().encode("Hello, World?");
    expect(verifySignature(SECRET, tampered, VECTOR)).toBe(false);
  });

  test("rejects a wrong secret", () => {
    expect(verifySignature("wrong-secret", BODY, VECTOR)).toBe(false);
  });

  test("rejects a missing header", () => {
    expect(verifySignature(SECRET, BODY, null)).toBe(false);
    expect(verifySignature(SECRET, BODY, undefined)).toBe(false);
    expect(verifySignature(SECRET, BODY, "")).toBe(false);
  });

  test("rejects the legacy sha1 header", () => {
    expect(verifySignature(SECRET, BODY, "sha1=7d38cdd689735b008b3c702edd92eea23791c5f6")).toBe(false);
  });

  test("rejects a header with the wrong length", () => {
    expect(verifySignature(SECRET, BODY, "sha256=757107ea")).toBe(false);
  });
});
