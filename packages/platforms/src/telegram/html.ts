/** Telegram's HTML mode only needs these three characters escaped outside of attributes. */
export function escapeHtml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/** Splits long plain text into escaped pieces that each fit in one Telegram message (4,096). */
export function escapedChunks(text: string, limit = 3500): string[] {
  const chunks: string[] = [];
  let current = "";
  const push = () => {
    if (current.trim()) chunks.push(current.trim());
    current = "";
  };
  for (const part of text.split(/(?<=\s)/)) {
    if (current.length + escapeHtml(part).length > limit) push();
    if (escapeHtml(part).length <= limit) {
      current += escapeHtml(part);
      continue;
    }
    // One "word" longer than a whole message.
    for (const char of part) {
      if (current.length + escapeHtml(char).length > limit) push();
      current += escapeHtml(char);
    }
  }
  push();
  return chunks;
}
