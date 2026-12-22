# ADR 0005：插件日志默认落盘

- 状态：已采纳（2026-12-23 随精简同步）
- 日期：2026-10-17

## 背景

`opencode serve --service` 的服务进程 stdout 指向 `/dev/null`，opencode 自身日志也不收录插件日志；只写 stdout 时服务态无法排障。

## 决策

日志保留 stdout 的同时，默认追加写入 `<状态目录>/ghw.log`：

- `logFile` 缺省 = `$XDG_STATE_HOME/opencode-github-webhook/ghw.log`；`"off"` 关闭；其他值 = 自定义路径。
- 单文件上限 5 MiB，到限改名为 `ghw.log.1` 并只保留一份。
- 打开/写入失败时停用文件写入并向 stdout 提示一次，不向调用方抛出。
- 每进程只保留一个 sink（`processState`），避免多 location 各持 fd 互相踩轮转。
- 日志行在写文件前已脱敏；文件权限 0600。

## 后果

- 服务态可直接 `tail -f` 状态目录里的 `ghw.log`。
- 多一份磁盘写入与轮转，上限约 10 MiB。
- 修改 `logFile` / `logLevel` 需重启生效。
