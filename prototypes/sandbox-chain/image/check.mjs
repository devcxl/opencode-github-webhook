// 在沙箱容器内自检隔离面：非 root、无宿主 HOME/密钥/Docker socket、无外网、共享克隆可见。
import dns from "node:dns/promises";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const exists = (target) => {
  try {
    fs.accessSync(target);
    return true;
  } catch {
    return false;
  }
};
const isSocket = (target) => {
  try {
    return fs.lstatSync(target).isSocket();
  } catch {
    return false;
  }
};

const withTimeout = (promise, ms, fallback) =>
  Promise.race([
    promise,
    new Promise((resolve) => setTimeout(() => resolve(fallback), ms)),
  ]);

async function tcpProbe(host, port) {
  return withTimeout(
    new Promise((resolve) => {
      const socket = net.connect({ host, port });
      const finish = (result) => {
        socket.destroy();
        resolve(result);
      };
      socket.setTimeout(1500, () => finish({ ok: false, error: "timeout" }));
      socket.once("connect", () => finish({ ok: true }));
      socket.once("error", (error) => finish({ ok: false, error: error.code ?? error.message }));
    }),
    2000,
    { ok: false, error: "timeout" },
  );
}

const home = os.homedir();
const forbiddenEnvKeys = [
  "HALF_CABBAGE_API_KEY",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "AWS_SECRET_ACCESS_KEY",
  "SSH_AUTH_SOCK",
];
const presentForbiddenEnv = forbiddenEnvKeys.filter((key) => process.env[key] !== undefined);

const secretPaths = [
  path.join(home, ".ssh"),
  path.join(home, ".aws"),
  path.join(home, ".config", "gh"),
  path.join(home, ".git-credentials"),
  path.join(home, ".netrc"),
  "/root/.ssh",
  "/home/devcxl",
  "/var/run/docker.sock",
  "/run/docker.sock",
  "/run/podman/podman.sock",
];
const pathChecks = Object.fromEntries(secretPaths.map((target) => [target, exists(target)]));

const mountPoints = fs
  .readFileSync("/proc/self/mountinfo", "utf8")
  .trim()
  .split("\n")
  .map((line) => line.split(" ")[4])
  .filter(Boolean);
const hostHomeMounted = mountPoints.some(
  (mountPoint) => mountPoint === "/home/devcxl" || mountPoint.startsWith("/home/devcxl/"),
);

let dnsResult;
try {
  dnsResult = await withTimeout(
    dns.lookup("registry.npmjs.org").then((entry) => ({ ok: true, address: entry.address })),
    1500,
    { ok: false, error: "timeout" },
  );
} catch (error) {
  dnsResult = { ok: false, error: error.code ?? error.message };
}
const tcpPublic = await tcpProbe("1.1.1.1", 443);
const tcpHostGateway = await tcpProbe("172.17.0.1", 80);
const interfaces = fs
  .readFileSync("/proc/net/dev", "utf8")
  .trim()
  .split("\n")
  .slice(2)
  .map((line) => line.trim().split(":")[0]?.trim())
  .filter(Boolean);
const defaultRouteLines = fs
  .readFileSync("/proc/net/route", "utf8")
  .trim()
  .split("\n")
  .slice(1)
  .filter((line) => line.trim().split(/\s+/)[1] === "00000000");

let workspace = { readable: false, error: null };
try {
  const readme = fs.readFileSync("/workspace/README.md", "utf8");
  const require = createRequire("/workspace/package.json");
  const isNumber = require("is-number");
  workspace = {
    readable: readme.includes("sandbox-chain-fixture-69"),
    nodeModulesPresent: exists("/workspace/node_modules/is-number"),
    isNumberWorks: isNumber(2) === true && isNumber("x") === false,
    error: null,
  };
} catch (error) {
  workspace = { readable: false, error: error instanceof Error ? error.message : String(error) };
}

const result = {
  uid: process.getuid?.(),
  gid: process.getgid?.(),
  user: os.userInfo().username,
  home,
  hostname: os.hostname(),
  envKeys: Object.keys(process.env).sort(),
  presentForbiddenEnv,
  pathChecks,
  hostHomeMounted,
  homeIsHostHome: home === "/home/devcxl",
  dockerSocketAbsent: !exists("/var/run/docker.sock") && !exists("/run/docker.sock"),
  secretPathsAbsent: secretPaths
    .filter((target) => !target.startsWith("/var/run") && !target.startsWith("/run/"))
    .every((target) => !exists(target)),
  dns: dnsResult,
  tcpPublic,
  tcpHostGateway,
  defaultRouteCount: defaultRouteLines.length,
  interfaces,
  modelSocketIsSocket: isSocket("/run/ghw/model.sock"),
  controlSocketIsSocket: isSocket("/run/ghw/control.sock"),
  workspace,
};
console.log(JSON.stringify(result, null, 2));
