import { AgentDirectivesResult } from '../types/index.js';
import { guardedFetchFor } from '../net/index.js';
import { looksLikeHtml, PROBE_USER_AGENT } from './content-guards.js';

export interface AgentDirectivesDiscovererOptions {
  /** Target page URL being audited */
  pageUrl: string;
  /** Discovered help or llms-txt link URLs from HTML */
  helpLinks?: string[];
  /** Whether to probe host-level fallback endpoints (/llms.txt, /robots.txt) if not linked (default: true for root path, false for subpaths) */
  probeWellKnown?: boolean;
  /** Timeout for HTTP requests in milliseconds (default: 5000) */
  timeoutMs?: number;
  /** Custom fetch implementation (defaults to one that keeps public pages out of private networks) */
  fetchFn?: typeof fetch;
  /** Allow a page URL that is localhost or a private address (default: false) */
  allowPrivateNetwork?: boolean;
}

const MAX_DIRECTIVE_BYTES = 128 * 1024; // 128KB max text size

const AI_BOTS = ['gptbot', 'claudebot', 'google-extended', 'anthropic-ai', 'perplexitybot'];

interface RobotsRule {
  allow: boolean;
  pattern: string;
}

/** Matches a robots.txt path pattern, where `*` is any text and a trailing `$` anchors the end */
function robotsPatternMatches(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith('$');
  const parts = (anchored ? pattern.slice(0, -1) : pattern).split('*');
  if (!path.startsWith(parts[0]!)) return false;

  let position = parts[0]!.length;
  for (let i = 1; i < parts.length; i++) {
    const part = parts[i]!;
    if (anchored && i === parts.length - 1) {
      return path.length - part.length >= position && path.endsWith(part);
    }
    const found = path.indexOf(part, position);
    if (found === -1) return false;
    position = found + part.length;
  }
  return !anchored || position === path.length;
}

/** The longest matching pattern decides, and allow wins a tie (RFC 9309 section 2.2.2) */
function robotsRulesAllow(rules: RobotsRule[], path: string): boolean {
  let best: RobotsRule | undefined;
  for (const rule of rules) {
    if (!rule.pattern || !robotsPatternMatches(rule.pattern, path)) continue;
    if (
      !best ||
      rule.pattern.length > best.pattern.length ||
      (rule.pattern.length === best.pattern.length && rule.allow)
    ) {
      best = rule;
    }
  }
  return best ? best.allow : true;
}

/**
 * Checks robots.txt content to determine if AI agent bots may crawl a path (default: the site root).
 * Each bot follows the group that names it, or the `*` group when none does.
 */
export function analyzeRobotsTxt(
  robotsTxt: string,
  path: string = '/'
): { aiCrawlersAllowed: boolean; sitemapUrl?: string } {
  const groups = new Map<string, RobotsRule[]>();
  let currentAgents: string[] = [];
  let groupHasRules = false;
  let sitemapUrl: string | undefined;

  for (const rawLine of robotsTxt.replace(/^\uFEFF/, '').split(/\r\n|\r|\n/)) {
    const colon = rawLine.indexOf(':');
    if (colon === -1) continue;
    const key = rawLine.slice(0, colon).trim().toLowerCase();
    const rawValue = rawLine.slice(colon + 1);

    if (key === 'sitemap') {
      sitemapUrl ??= rawValue.trim() || undefined;
      continue;
    }

    const value = rawValue.split('#')[0]!.trim();
    if (key === 'user-agent') {
      // Consecutive user-agent lines share a group; one that follows rules starts a new group
      if (groupHasRules) {
        currentAgents = [];
        groupHasRules = false;
      }
      const agent = value.split('/')[0]!.trim().toLowerCase();
      currentAgents.push(agent);
      if (!groups.has(agent)) groups.set(agent, []);
    } else if (key === 'allow' || key === 'disallow') {
      groupHasRules = true;
      for (const agent of currentAgents) {
        groups.get(agent)!.push({ allow: key === 'allow', pattern: value });
      }
    }
  }

  const aiCrawlersAllowed = AI_BOTS.every((bot) =>
    robotsRulesAllow(groups.get(bot) ?? groups.get('*') ?? [], path)
  );
  return { aiCrawlersAllowed, sitemapUrl };
}

/**
 * Probes and extracts AI agent directives:
 * - /llms.txt and /llms-full.txt
 * - /robots.txt AI crawler policies
 * - /sitemap.xml Presence
 */
export async function discoverAgentDirectives(
  options: AgentDirectivesDiscovererOptions
): Promise<AgentDirectivesResult> {
  const { pageUrl, helpLinks = [], timeoutMs = 5000 } = options;
  const fetchFn = options.fetchFn ?? (await guardedFetchFor(pageUrl, options));
  const errors: string[] = [];

  let origin = '';
  let pathname = '/';
  let robotsPath = '/';
  try {
    const parsed = new URL(pageUrl);
    origin = parsed.origin;
    pathname = parsed.pathname || '/';
    robotsPath = pathname + parsed.search;
  } catch {
    origin = pageUrl;
  }

  const shouldProbeWellKnown =
    options.probeWellKnown !== undefined
      ? options.probeWellKnown
      : pathname === '/' || pathname === '' || pathname === '/index.html';

  let hasLlmsTxt = false;
  let llmsTxtUrl: string | undefined;
  let llmsTxtContent: string | undefined;
  let hasLlmsFullTxt = false;
  let llmsFullTxtUrl: string | undefined;
  let hasRobotsTxt = false;
  let robotsTxtContent: string | undefined;
  let aiCrawlersAllowed: boolean | undefined;
  let hasSitemapXml = false;
  let sitemapUrl: string | undefined;

  // 1. Probe candidate llms.txt URLs
  const llmsCandidates: string[] = [];
  for (const url of helpLinks) {
    if (url.includes('llms') && !llmsCandidates.includes(url)) {
      llmsCandidates.push(url);
    }
  }
  if (shouldProbeWellKnown && origin && origin.startsWith('http')) {
    const standardLlms = new URL('/llms.txt', origin).href;
    if (!llmsCandidates.includes(standardLlms)) {
      llmsCandidates.push(standardLlms);
    }
  }

  for (const candidate of llmsCandidates) {
    try {
      const res = await fetchFn(candidate, {
        headers: {
          'Accept': 'text/plain, text/markdown, */*',
          'User-Agent': PROBE_USER_AGENT,
        },
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (res.ok) {
        const text = await res.text();
        const trimmed = text.trim();
        // Guard against HTML error pages returned with HTTP 200
        if (!looksLikeHtml(trimmed, res.headers?.get?.('content-type'))) {
          hasLlmsTxt = true;
          llmsTxtUrl = candidate;
          llmsTxtContent = trimmed.slice(0, MAX_DIRECTIVE_BYTES);
          break;
        }
      }
    } catch (err: any) {
      if (helpLinks.includes(candidate)) {
        errors.push(`Failed to fetch linked llms.txt at ${candidate}: ${err.message || String(err)}`);
      }
    }
  }

  // 2. Probe llms-full.txt
  if (origin && origin.startsWith('http')) {
    const fullLlmsUrl = new URL('/llms-full.txt', origin).href;
    try {
      const res = await fetchFn(fullLlmsUrl, {
        headers: {
          'Accept': 'text/plain, text/markdown, */*',
          'User-Agent': PROBE_USER_AGENT,
        },
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (res.ok) {
        const text = await res.text();
        const trimmed = text.trim();
        if (!looksLikeHtml(trimmed, res.headers?.get?.('content-type'))) {
          hasLlmsFullTxt = true;
          llmsFullTxtUrl = fullLlmsUrl;
        }
      }
    } catch {}
  }

  // 3. Probe robots.txt
  if (origin && origin.startsWith('http')) {
    const robotsUrl = new URL('/robots.txt', origin).href;
    try {
      const res = await fetchFn(robotsUrl, {
        headers: {
          'Accept': 'text/plain, */*',
          'User-Agent': PROBE_USER_AGENT,
        },
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (res.ok) {
        const text = await res.text();
        const trimmed = text.trim();
        if (!looksLikeHtml(trimmed, res.headers?.get?.('content-type'))) {
          hasRobotsTxt = true;
          robotsTxtContent = trimmed.slice(0, MAX_DIRECTIVE_BYTES);
          const analysis = analyzeRobotsTxt(trimmed, robotsPath);
          aiCrawlersAllowed = analysis.aiCrawlersAllowed;
          if (analysis.sitemapUrl) {
            hasSitemapXml = true;
            sitemapUrl = analysis.sitemapUrl;
          }
        }
      }
    } catch {}
  }

  // 4. Probe sitemap.xml fallback
  if (!hasSitemapXml && origin && origin.startsWith('http')) {
    const candidateSitemap = new URL('/sitemap.xml', origin).href;
    try {
      const res = await fetchFn(candidateSitemap, {
        headers: {
          'Accept': 'application/xml, text/xml, */*',
          'User-Agent': PROBE_USER_AGENT,
        },
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (res.ok) {
        const text = await res.text();
        const trimmed = text.trim();
        if (
          !looksLikeHtml(trimmed) &&
          (trimmed.includes('<urlset') || trimmed.includes('<sitemapindex'))
        ) {
          hasSitemapXml = true;
          sitemapUrl = candidateSitemap;
        }
      }
    } catch {}
  }

  return {
    hasLlmsTxt,
    llmsTxtUrl,
    llmsTxtContent,
    hasLlmsFullTxt,
    llmsFullTxtUrl,
    hasRobotsTxt,
    robotsTxtContent,
    aiCrawlersAllowed,
    hasSitemapXml,
    sitemapUrl,
    errors,
  };
}
