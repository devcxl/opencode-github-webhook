/**
 * 转发通道的线格式（ADR 0004）：GitHub 转发服务在 WebSocket 上双向交换的帧。
 *
 * Go 客户端用 `encoding/json` 解码，字段名大小写不敏感 —— 所以它写出的 key 不保证正好是
 * `Header`/`Body`。实测证据（M5 验收）：第一帧真实数据并未携带这里拼写的 `Header`/`Body`，
 * 于是被判为 "missing X-GitHub-Event"。所以解析接受几种可能的拼写，读不出的帧会把真实 key
 * 记进日志，而不是静默失败。
 */

/** 一帧里 Header/Body 的可能拼写：转发服务不保证大小写。 */
export interface ForwardFrame {
  Header?: Record<string, string[]>;
  header?: Record<string, string[]>;
  headers?: Record<string, string[]>;
  Body?: string;
  body?: string;
}

/** 解析后的帧。消息不是 JSON 时抛错 —— 诊断由调用方负责。 */
export function decodeFrame(message: string | Uint8Array): ForwardFrame {
  return JSON.parse(typeof message === "string" ? message : new TextDecoder().decode(message)) as ForwardFrame;
}

/** 帧里的 header 映射，无论转发方选了哪种拼写。 */
export function frameHeaders(frame: ForwardFrame): Record<string, string[]> | undefined {
  return frame.Header ?? frame.header ?? frame.headers;
}

function frameBody(frame: ForwardFrame): string {
  return frame.Body ?? frame.body ?? "";
}

/** 把帧转成共享 delivery handler 消费的 (headers, 原始 body) 二元组。 */
export function decodeDelivery(frame: ForwardFrame): { headers: Headers; raw: Uint8Array } {
  const headers = new Headers();
  for (const [name, values] of Object.entries(frameHeaders(frame) ?? {})) {
    for (const value of Array.isArray(values) ? values : [String(values)]) headers.append(name, value);
  }
  const raw = new Uint8Array(Buffer.from(frameBody(frame), "base64"));
  return { headers, raw };
}

/** GitHub 会在 hook 的 delivery 页面展示它：我们应答的 receipt，body 以 base64 包裹。 */
export function encodeReceipt(result: { status: number; body: Record<string, unknown> }): string {
  return JSON.stringify({
    Status: result.status,
    Header: { "Content-Type": ["application/json"] },
    Body: Buffer.from(JSON.stringify(result.body), "utf8").toString("base64"),
  });
}
