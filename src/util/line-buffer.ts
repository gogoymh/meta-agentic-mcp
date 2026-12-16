/** Generous ceilings: far above any real MCP message, low enough to stop memory exhaustion. */
export const DEFAULT_MAX_LINE_CHARS = 64 * 1024 * 1024;
export const DEFAULT_MAX_HTTP_BODY_BYTES = 16 * 1024 * 1024;

export class LineTooLongError extends Error {
  constructor(limit: number) {
    super(`Message exceeds the ${limit}-character line limit`);
  }
}

/**
 * Newline-delimited message splitter with a hard size limit.
 * Only newly received text is scanned, so large messages stay linear.
 */
export class LineBuffer {
  private parts: string[] = [];
  private length = 0;

  constructor(private readonly maxChars = DEFAULT_MAX_LINE_CHARS) {}

  /** Returns the complete, trimmed, non-empty lines. Throws LineTooLongError past the limit. */
  public push(chunk: string): string[] {
    const lines: string[] = [];
    let start = 0;
    let idx = chunk.indexOf('\n');
    while (idx !== -1) {
      this.append(chunk.slice(start, idx));
      const line = this.parts.join('').trim();
      this.clear();
      if (line) lines.push(line);
      start = idx + 1;
      idx = chunk.indexOf('\n', start);
    }
    if (start < chunk.length) this.append(chunk.slice(start));
    return lines;
  }

  public clear(): void {
    this.parts = [];
    this.length = 0;
  }

  private append(text: string): void {
    this.length += text.length;
    if (this.length > this.maxChars) {
      this.clear();
      throw new LineTooLongError(this.maxChars);
    }
    this.parts.push(text);
  }
}
