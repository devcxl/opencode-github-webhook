export interface EventLike {
  type: string;
  data?: unknown;
}

export interface AssistantText {
  assistantMessageID: string;
  ordinal: number;
  text: string;
}

export interface TextCollector {
  handle(event: EventLike): void;
  /** Newest assistant text seen for this session, with the identity needed to detect the next one. */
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
 * The plugin session domain has no message-read method, but `session.text.ended` is a durable
 * event carrying the full text of an assistant message (docs/research §C11). One long-lived
 * subscription feeds this collector, so a message can never be missed because we subscribed late.
 *
 * Note: this event can arrive *after* the session reports itself idle, so callers must wait for a
 * new `assistantMessageID` instead of reading once (design §5.2).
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
      if (existing && existing.ordinal > ordinal) return;

      // Refresh insertion order so the trim below drops the least recently active session.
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
