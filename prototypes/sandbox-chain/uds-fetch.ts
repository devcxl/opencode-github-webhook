/**
 * 让标准 fetch / @opencode/client 通过 Unix Domain Socket 访问沙箱内控制桥。
 * Bun 的 fetch 支持非标准的 `unix` 选项（不经过任何 TCP 端口）。
 */
export function createUdsFetch(socketPath: string): typeof fetch {
  const udsFetch = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    let requestInit = init;
    if (typeof Request !== "undefined" && input instanceof Request && init === undefined) {
      requestInit = {
        method: input.method,
        headers: input.headers,
        body: input.body,
        ...(input.body ? { duplex: "half" } : {}),
      } as RequestInit;
    }
    let requestUrl = url;
    // 修复错误相对 URL 没有意义；SDK 总是传绝对 URL。
    if (!/^https?:\/\//.test(requestUrl)) requestUrl = `http://opencode.local${requestUrl}`;
    return fetch(requestUrl, {
      ...(requestInit ?? {}),
      unix: socketPath,
    } as RequestInit & { unix: string });
  };
  return udsFetch as typeof fetch;
}
