import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createLogFileSink, resolveLogPath } from "../src/core/log-file.ts";
import { tempDir } from "./helpers.ts";

/**
 * 日志文件 sink：整行追加、创建（0600）、按大小轮转（保留 1 份）、失败降级、关闭。
 * 全部用临时目录，不碰真实状态目录。
 */

function captureNotice(): { lines: string[]; notice: (line: string) => void } {
  const lines: string[] = [];
  return { lines, notice: (line) => lines.push(line) };
}

describe("log file sink", () => {
  test("appends whole lines and creates a 0600 file", () => {
    const path = join(tempDir("ghw-log-"), "ghw.log");
    const sink = createLogFileSink({ path });

    sink.write('{"msg":"第一行"}');
    sink.write('{"msg":"第二行"}');
    sink.close();

    expect(readFileSync(path, "utf8")).toBe('{"msg":"第一行"}\n{"msg":"第二行"}\n');
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  test("rotates when the next line would exceed the cap and keeps exactly one rotated file", () => {
    const dir = tempDir("ghw-log-");
    const path = join(dir, "ghw.log");
    const sink = createLogFileSink({ path, maxBytes: 20 });

    // 11 字节 + 6 字节 <= 20；再加 6 字节越界，写第三行前轮转。
    sink.write("line-one"); // 9 + 1 = 10
    sink.write("line-2"); // 7 → 17
    sink.write("line-333"); // 9 → 越界，先轮转
    sink.write("line-4"); // 7 → 当前 9 + 7 <= 20
    sink.close();

    const rotated = `${path}.1`;
    expect(readFileSync(rotated, "utf8")).toBe("line-one\nline-2\n");
    expect(readFileSync(path, "utf8")).toBe("line-333\nline-4\n");
    expect(existsSync(`${path}.2`)).toBe(false);

    // 再越界一次：只保留最新的 .1，旧的被覆盖。
    const again = createLogFileSink({ path, maxBytes: 20 });
    again.write("line-5555");
    again.close();

    const rotatedAgain = readFileSync(rotated, "utf8");
    expect(rotatedAgain).toBe("line-333\nline-4\n");
    expect(readFileSync(path, "utf8")).toBe("line-5555\n");
  });

  test("a failure degrades to stdout: no throw and exactly one notice", () => {
    const dir = tempDir("ghw-log-");
    // 父路径是普通文件，目录创建与打开都会失败。
    const blocked = join(dir, "blocked");
    writeFileSync(blocked, "not a directory");
    const { lines, notice } = captureNotice();

    const sink = createLogFileSink({ path: join(blocked, "ghw.log"), notice });
    expect(() => sink.write('{"msg":"first"}')).not.toThrow();
    expect(() => sink.write('{"msg":"second"}')).not.toThrow();
    expect(lines).toHaveLength(1);

    const noticeLine = JSON.parse(lines[0] ?? "{}") as { level?: string; msg?: string };
    expect(noticeLine.level).toBe("warn");
    expect(noticeLine.msg).toContain("日志文件写入已停用");
    sink.close();
  });

  test("close is idempotent and later writes are a no-op", () => {
    const path = join(tempDir("ghw-log-"), "ghw.log");
    const sink = createLogFileSink({ path });
    sink.write("before");
    sink.close();
    expect(() => sink.close()).not.toThrow();
    expect(() => sink.write("after")).not.toThrow();
    expect(readFileSync(path, "utf8")).toBe("before\n");
    expect(statSync(path).size).toBe("before\n".length);
  });

  test("resolves the default, custom and off paths", () => {
    const stateHome = tempDir("ghw-xdg-");
    expect(resolveLogPath(undefined, { XDG_STATE_HOME: stateHome })).toBe(
      join(stateHome, "opencode-github-webhook", "ghw.log"),
    );
    expect(resolveLogPath("/var/log/ghw.log", { XDG_STATE_HOME: stateHome })).toBe("/var/log/ghw.log");
    expect(resolveLogPath("off", { XDG_STATE_HOME: stateHome })).toBeUndefined();
  });
});
