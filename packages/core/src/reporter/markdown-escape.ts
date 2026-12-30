/** Escapes text from a scanned site so it cannot break a Markdown table or inject markup */
export function escapeMarkdown(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/[\\`*[\]|]/g, '\\$&')
    .replace(/\s*[\r\n]+\s*/g, ' ');
}

/** Wraps text in a Markdown code span that is safe inside a table cell */
export function codeSpan(text: string): string {
  return `\`${text.replace(/\s*[\r\n]+\s*/g, ' ').replace(/`/g, "'").replace(/\|/g, '\\|')}\``;
}

/** Links to an audited page, or shows the address as text when it is not a web URL */
export function pageLink(url: string): string {
  if (!/^https?:\/\//i.test(url)) return escapeMarkdown(url);
  const target = url.replace(/[\s<>()|\\]/g, (c) => `%${c.charCodeAt(0).toString(16).padStart(2, '0').toUpperCase()}`);
  return `[${escapeMarkdown(url)}](${target})`;
}
