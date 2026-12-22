// 容器内控制桥：监听挂载出来的 Unix Domain Socket，转发到容器回环上的 opencode server。
// 这样宿主在 agent 容器 --network none 下仍可经 UDS 驱动 opencode（反向于 modelProxy 转发器）。
import fs from "node:fs";
import net from "node:net";

const [listenPath, targetHost, targetPort] = process.argv.slice(2);
if (!listenPath || !targetHost || !targetPort) {
  console.error("usage: control-bridge.mjs <unixListenPath> <targetHost> <targetPort>");
  process.exit(2);
}
try {
  fs.unlinkSync(listenPath);
} catch {
  // 没有旧 socket 文件是正常情况。
}

const server = net.createServer((client) => {
  const upstream = net.connect(Number(targetPort), targetHost);
  const destroy = () => {
    client.destroy();
    upstream.destroy();
  };
  client.on("error", destroy);
  upstream.on("error", destroy);
  client.pipe(upstream).pipe(client);
});
server.on("error", (error) => {
  console.error(`[control-bridge] listen error: ${error.message}`);
  process.exit(1);
});
server.listen(listenPath, () => {
  console.log(`[control-bridge] unix:${listenPath} -> ${targetHost}:${targetPort}`);
});
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => {
    server.close(() => {
      try {
        fs.unlinkSync(listenPath);
      } catch {
        // 忽略清理失败。
      }
      process.exit(0);
    });
  });
}
