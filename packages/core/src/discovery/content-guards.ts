/** User-Agent sent with discovery probes */
export const PROBE_USER_AGENT =
  'WebMCP-Validator/0.2.0 (+https://github.com/ibsoftssocial/webmcp-validator-sdk)';

/**
 * Whether a response body is an HTML page. Many single-page apps answer every unknown path with
 * their home page and HTTP 200, which must not count as a robots.txt, llms.txt or manifest.
 */
export function looksLikeHtml(body: string, contentType?: string | null): boolean {
  let text = body.replace(/^\uFEFF/, '').trimStart();
  while (text.startsWith('<!--')) {
    const end = text.indexOf('-->');
    if (end === -1) break;
    text = text.slice(end + 3).trimStart();
  }
  const start = text.slice(0, 20).toLowerCase();
  if (/^<(!doctype html|html|head|body)\b/.test(start)) return true;
  return start.startsWith('<') && !start.startsWith('<?xml') && !!contentType?.toLowerCase().includes('text/html');
}

const NAMED_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** Decodes the XML entities that sitemaps are required to use inside <loc> */
export function decodeXmlEntities(text: string): string {
  return text.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(amp|lt|gt|quot|apos));/gi, (match, hex, dec, named) => {
    if (named) return NAMED_ENTITIES[named.toLowerCase()] ?? match;
    const code = hex ? parseInt(hex, 16) : parseInt(dec, 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
  });
}
