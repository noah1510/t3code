/**
 * Lightweight TTS sanitizer ("belt and suspenders") that strips any Markdown syntax,
 * links, code fences, or raw URLs that slip past `AGENTS.md` v2 before speech synthesis.
 */
export function sanitizeTextForSpeech(raw: string): string {
  if (!raw) return "";

  let text = raw;

  // Drop fenced code blocks entirely so raw code is never read aloud.
  text = text.replace(/```[\s\S]*?```/g, " ");

  // Convert Markdown images ![alt](url) -> alt and links [label](url) -> label.
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");

  // Drop autolinks and bare URLs (http/https/file/t3-thread).
  text = text.replace(/<(?:https?|file|t3-thread):\/\/[^>]+>/gi, "");
  text = text.replace(/\b(?:https?|file|t3-thread):\/\/\S+/gi, "");

  // Unwrap inline code backticks.
  text = text.replace(/`+([^`]+)`+/g, "$1");

  // Strip Markdown headings, blockquotes, horizontal rules, and list bullets at line starts.
  text = text.replace(/^[ \t]*(?:#{1,6}[ \t]+|>[ \t]*|[-*•+][ \t]+|\d+[.)][ \t]+)/gm, "");
  text = text.replace(/^[ \t]*[-*_]{3,}[ \t]*$/gm, " ");

  // Strip bold, italic, and strikethrough markers without touching identifiers containing single underscores.
  text = text.replace(/\*\*\*([^*]+)\*\*\*/g, "$1");
  text = text.replace(/\*\*([^*]+)\*\*/g, "$1");
  text = text.replace(/\*([^*\n]+)\*/g, "$1");
  text = text.replace(/___(.+?)___/g, "$1");
  text = text.replace(/__(.+?)__/g, "$1");
  text = text.replace(/~~([^~]+)~~/g, "$1");

  // Clean leftover stray backticks or asterisks.
  text = text.replace(/[`*]/g, "");

  // Collapse line breaks and excess whitespace into clean spoken text.
  text = text
    .replace(/\r?\n+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();

  return text;
}
