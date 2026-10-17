/** 事件的最小形状，便于测试直接构造。 */
export interface EventLike {
  type: string;
  data?: unknown;
}

/** 一条 assistant 文本及其身份：ordinal 用来丢弃迟到的旧文本。 */
export interface AssistantText {
  assistantMessageID: string;
  ordinal: number;
  text: string;
}

/** 每个 session 只缓存最新一条 assistant 文本；容量上限见 createTextCollector 的 maxSessions。 */
export interface TextCollector {
  handle(event: EventLike): void;
  /** 该 session 目前看到的最新 assistant 文本，附带识别下一条所需的身份信息。 */
  latest(sessionID: string): AssistantText | null;
  forget(sessionID: string): void;
  readonly size: number;
}

interface TextEndedData {
  sessionID?: unknown;
  assistantMessageID?: unknown;
  ordinal?: unknown;
  text?: unknown;
}

/**
 * 插件会话域没有读消息的方法，但 `session.text.ended` 是 durable 事件，携带 assistant 消息的完整文本
 * （docs/research §C11）。一个长驻订阅喂这个收集器，消息因此不会因为我们订阅晚了而错过。
 *
 * 注意：该事件**可能晚于**会话自报 idle 到达，所以调用方必须等新的 `assistantMessageID`，不能只读一次（design §5.2）。
 */
export function createTextCollector(options: { maxSessions?: number } = {}): TextCollector {
  const maxSessions = options.maxSessions ?? 64;
  const entries = new Map<string, AssistantText>();

  return {
    handle(event) {
      if (event.type !== "session.text.ended") return;
      const data = event.data as TextEndedData | undefined;
      if (!data || typeof data.sessionID !== "string" || typeof data.assistantMessageID !== "string") return;

      const ordinal = typeof data.ordinal === "number" ? data.ordinal : 0;
      const text = typeof data.text === "string" ? data.text : "";
      const existing = entries.get(data.sessionID);
      // 事件可能乱序到达：手头已有更新的 ordinal 就丢掉这条迟到的旧文本。
      if (existing && existing.ordinal > ordinal) return;

      // 刷新插入顺序，好让下面的裁剪丢掉最久未活跃的 session。
      entries.delete(data.sessionID);
      entries.set(data.sessionID, { assistantMessageID: data.assistantMessageID, ordinal, text });
      while (entries.size > maxSessions) {
        const oldest = entries.keys().next();
        if (oldest.done) break;
        entries.delete(oldest.value);
      }
    },
    latest(sessionID) {
      return entries.get(sessionID) ?? null;
    },
    forget(sessionID) {
      entries.delete(sessionID);
    },
    get size() {
      return entries.size;
    },
  };
}
