export interface SseEvent {
  event?: string;
  data: string;
}

/** 增量 SSE 解析：按行切分，空行结束一个事件；忽略 `:` 心跳注释。 */
export class SseParser {
  private buffer = "";
  private dataLines: string[] = [];
  private eventName: string | undefined;

  push(text: string): SseEvent[] {
    this.buffer += text;
    const events: SseEvent[] = [];
    let newline = this.buffer.indexOf("\n");
    while (newline >= 0) {
      let line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      this.consumeLine(line, events);
      newline = this.buffer.indexOf("\n");
    }
    return events;
  }

  flush(): SseEvent[] {
    const events: SseEvent[] = [];
    if (this.buffer.length > 0) {
      let line = this.buffer;
      this.buffer = "";
      if (line.endsWith("\r")) line = line.slice(0, -1);
      this.consumeLine(line, events);
    }
    this.emit(events);
    return events;
  }

  private consumeLine(line: string, events: SseEvent[]): void {
    if (line === "") {
      this.emit(events);
      return;
    }
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon >= 0 ? line.slice(0, colon) : line;
    let value = colon >= 0 ? line.slice(colon + 1) : "";
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") this.dataLines.push(value);
    else if (field === "event") this.eventName = value;
  }

  private emit(events: SseEvent[]): void {
    if (this.dataLines.length === 0) {
      this.eventName = undefined;
      return;
    }
    events.push({
      ...(this.eventName !== undefined ? { event: this.eventName } : {}),
      data: this.dataLines.join("\n"),
    });
    this.dataLines = [];
    this.eventName = undefined;
  }
}
