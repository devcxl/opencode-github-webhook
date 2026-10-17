import { describe, expect, test } from "bun:test";
import { decodeDelivery, decodeFrame, encodeReceipt, frameHeaders } from "../src/host/forward-frames.ts";

/**
 * The frame codec (ADR 0004). Live acceptance taught us its one tricky rule: the forwarder writes
 * its keys with Go's `encoding/json` (case-insensitive), so the header map may arrive spelled
 * `Header`, `header` or `headers` — the first real frame proved it. These tests pin the accepted
 * spellings, the base64 body decode, and the receipt the operator sees on the hook's page.
 */

describe("forward frame codec", () => {
  test("accepts every spelling of the header key the forwarder has been seen to use", () => {
    expect(frameHeaders({ Header: { "X-GitHub-Event": ["issues"] } })).toEqual({ "X-GitHub-Event": ["issues"] });
    expect(frameHeaders({ header: { "X-GitHub-Event": ["issues"] } })).toEqual({ "X-GitHub-Event": ["issues"] });
    expect(frameHeaders({ headers: { "X-GitHub-Event": ["issues"] } })).toEqual({ "X-GitHub-Event": ["issues"] });
    expect(frameHeaders({})).toBeUndefined();
  });

  test("decodeFrame reads a JSON string or bytes, and throws on anything else", () => {
    expect(decodeFrame('{"Body":"e30="}')).toEqual({ Body: "e30=" });
    expect(decodeFrame(new TextEncoder().encode('{"body":"e30="}'))).toEqual({ body: "e30=" });
    expect(() => decodeFrame("not json")).toThrow();
  });

  test("decodeDelivery turns a frame into the (headers, raw body) pair the delivery handler takes", () => {
    const payload = JSON.stringify({ action: "opened" });
    const delivered = decodeDelivery({
      header: { "X-GitHub-Event": ["issues"], "X-GitHub-Delivery": ["d-1"] },
      body: Buffer.from(payload, "utf8").toString("base64"),
    });
    expect(delivered.headers.get("x-github-event")).toBe("issues");
    expect(delivered.headers.get("x-github-delivery")).toBe("d-1");
    expect(new TextDecoder().decode(delivered.raw)).toBe(payload);
  });

  test("a header value that is not an array still lands in the Headers", () => {
    const delivered = decodeDelivery({ header: { "X-GitHub-Event": "issues" as unknown as string[] } });
    expect(delivered.headers.get("x-github-event")).toBe("issues");
  });

  test("a frame without headers or body decodes to an empty delivery", () => {
    const delivered = decodeDelivery({});
    expect(delivered.headers.get("x-github-event")).toBeNull();
    expect(delivered.raw.length).toBe(0);
  });

  test("encodeReceipt base64-encodes the JSON body the way GitHub shows it", () => {
    const receipt = JSON.parse(encodeReceipt({ status: 202, body: { outcome: "accepted" } })) as {
      Status: number;
      Header: Record<string, string[]>;
      Body: string;
    };
    expect(receipt.Status).toBe(202);
    expect(receipt.Header).toEqual({ "Content-Type": ["application/json"] });
    expect(JSON.parse(Buffer.from(receipt.Body, "base64").toString("utf8"))).toEqual({ outcome: "accepted" });
  });
});
