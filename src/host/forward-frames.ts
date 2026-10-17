/**
 * The wire format of the forward channel (ADR 0004): the frames GitHub's forwarding service
 * exchanges over the WebSocket, in both directions.
 *
 * The Go client decodes with `encoding/json`, which matches field names case-insensitively — so the
 * key it writes is not guaranteed to be exactly `Header`/`Body`. Live evidence (M5 acceptance): the
 * first real frame did not carry `Header`/`Body` as spelled here and was rejected as "missing
 * X-GitHub-Event". Parsing therefore accepts the plausible spellings, and a frame we cannot read is
 * logged with its real keys instead of failing silently.
 */

export interface ForwardFrame {
  Header?: Record<string, string[]>;
  header?: Record<string, string[]>;
  headers?: Record<string, string[]>;
  Body?: string;
  body?: string;
}

/** The parsed frame. Throws when the message is not JSON — the caller owns that diagnosis. */
export function decodeFrame(message: string | Uint8Array): ForwardFrame {
  return JSON.parse(typeof message === "string" ? message : new TextDecoder().decode(message)) as ForwardFrame;
}

/** The header map of a frame, whatever spelling the forwarder chose. */
export function frameHeaders(frame: ForwardFrame): Record<string, string[]> | undefined {
  return frame.Header ?? frame.header ?? frame.headers;
}

function frameBody(frame: ForwardFrame): string {
  return frame.Body ?? frame.body ?? "";
}

/** Turn a frame into the (headers, raw body) pair the shared delivery handler consumes. */
export function decodeDelivery(frame: ForwardFrame): { headers: Headers; raw: Uint8Array } {
  const headers = new Headers();
  for (const [name, values] of Object.entries(frameHeaders(frame) ?? {})) {
    for (const value of Array.isArray(values) ? values : [String(values)]) headers.append(name, value);
  }
  const raw = new Uint8Array(Buffer.from(frameBody(frame), "base64"));
  return { headers, raw };
}

/** GitHub shows this on the hook's delivery page: the receipt of what we answered, base64-wrapped. */
export function encodeReceipt(result: { status: number; body: Record<string, unknown> }): string {
  return JSON.stringify({
    Status: result.status,
    Header: { "Content-Type": ["application/json"] },
    Body: Buffer.from(JSON.stringify(result.body), "utf8").toString("base64"),
  });
}
