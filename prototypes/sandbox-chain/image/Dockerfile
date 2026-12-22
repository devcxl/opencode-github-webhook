FROM node:22-bookworm

# opencode 二进制由构建脚本临时复制进上下文（约 258MB，不提交进仓库）。
COPY opencode /usr/local/bin/opencode
COPY forwarder.mjs /opt/ghw/forwarder.mjs
COPY control-bridge.mjs /opt/ghw/control-bridge.mjs
COPY check.mjs /opt/ghw/check.mjs
RUN chmod 0755 /usr/local/bin/opencode /opt/ghw/forwarder.mjs /opt/ghw/control-bridge.mjs /opt/ghw/check.mjs \
  && mkdir -p /workspace /run/ghw \
  && chown node:node /workspace /run/ghw

USER node
WORKDIR /workspace
