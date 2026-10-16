export interface EventLike {
  type: string;
  data?: unknown;
}

interface Entry {
  ordinal: number;
  text: string;
}

export interface TextCollector {
  handle(event: EventLike): void;
  /** Text of the highest-ordinal assistant message seen for this session, if any. */
  latest(sessionID: string): string | null;
  forget(sessionID: string): void;
  readonly size: number;
}

interface TextEndedData {
  sessionID?: unknown;
  ordinal?: unknown;
  text?: unknown;
}

/**
 * The plugin session domain has no message-read method, but `session.text.ended` is a durable
 * event carrying the full text of an assistant message (docs/research §C11). One long-lived
 * subscription feeds this collector, so a message can never be missed because we subscribed late.
 */
export function createTextCollector(options: { maxSessions?: number } = {}): TextCollector {
  const maxSessions = options.maxSessions ?? 64;
  const entries = new Map<string, Entry>();

  return {
    handle(event) {
      if (event.type !== "session.text.ended") return;
      const data = event.data as TextEndedData | undefined;
      if (!data || typeof data.sessionID !== "string") return;

      const ordinal = typeof data.ordinal === "number" ? data.ordinal : 0;
      const text = typeof data.text === "string" ? data.text : "";
      const existing = entries.get(data.sessionID);
      if (existing && existing.ordinal > ordinal) return;

      // Refresh insertion order so the trim below drops the least recently active session.
      entries.delete(data.sessionID);
      entries.set(data.sessionID, { ordinal, text });
      while (entries.size > maxSessions) {
        const oldest = entries.keys().next();
        if (oldest.done) break;
        entries.delete(oldest.value);
      }
    },
    latest(sessionID) {
      return entries.get(sessionID)?.text ?? null;
    },
    forget(sessionID) {
      entries.delete(sessionID);
    },
    get size() {
      return entries.size;
    },
  };
}
