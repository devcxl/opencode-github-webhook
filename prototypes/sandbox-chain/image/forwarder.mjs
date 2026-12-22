// 容器内本地 TCP -> Unix Domain Socket 转发器（--network none 下访问宿主 modelProxy UDS）。
import net from "node:net";

const [listenHost, listenPort, socketPath] = process.argv.slice(2);
if (!listenHost || !listenPort || !socketPath) {
  console.error("usage: forwarder.mjs <listenHost> <listenPort> <unixSocketPath>");
  process.exit(2);
}

const server = net.createServer((client) => {
  const upstream = net.connect(socketPath);
  const destroy = () => {
    client.destroy();
    upstream.destroy();
  };
  client.on("error", destroy);
  upstream.on("error", destroy);
  client.pipe(upstream).pipe(client);
});
server.on("error", (error) => {
  console.error(`[forwarder] listen error: ${error.message}`);
  process.exit(1);
});
server.listen(Number(listenPort), listenHost, () => {
  console.log(`[forwarder] ${listenHost}:${listenPort} -> unix:${socketPath}`);
});
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
