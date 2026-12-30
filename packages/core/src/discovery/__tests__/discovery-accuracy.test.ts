import { describe, it, expect } from 'vitest';
import { analyzeRobotsTxt, discoverAgentDirectives, discoverManifest, parseSitemapXml, fetchAndParseSitemap, runMultiSourceDiscovery } from '../index.js';
import { decodeXmlEntities, looksLikeHtml } from '../content-guards.js';
import { DiscoveredTool } from '../../types/index.js';

const allowed = (robots: string, path?: string) => analyzeRobotsTxt(robots, path).aiCrawlersAllowed;
const respond = (routes: Record<string, string>, fallback?: string) =>
  (async (url: string) => {
    const body = routes[new URL(url).pathname] ?? fallback;
    return body === undefined ? new Response('', { status: 404 }) : new Response(body, { status: 200 });
  }) as unknown as typeof fetch;

describe('robots.txt analysis', () => {
  it('does not carry one group\'s rules over to the next', () => {
    expect(allowed('User-agent: GPTBot\nAllow: /\n\nUser-agent: BadBot\nDisallow: /')).toBe(true);
    expect(allowed('User-agent: GPTBot\nDisallow: /\n\nUser-agent: Googlebot\nAllow: /')).toBe(false);
  });

  it('prefers a group that names the bot over the * group', () => {
    const named = ['GPTBot', 'ClaudeBot', 'Google-Extended', 'anthropic-ai', 'PerplexityBot'].map((b) => `User-agent: ${b}`).join('\n');
    expect(allowed(`User-agent: *\nDisallow: /\n\n${named}\nAllow: /`)).toBe(true);
    expect(allowed(`User-agent: *\nDisallow: /\n\nUser-agent: GPTBot\nAllow: /`)).toBe(false);
  });

  it('applies the longest match, and allow on a tie', () => {
    const robots = 'User-agent: *\nDisallow: /\nAllow: /docs/\nDisallow: /docs/private*.html$';
    expect(allowed(robots, '/')).toBe(false);
    expect(allowed(robots, '/docs/intro')).toBe(true);
    expect(allowed(robots, '/docs/private-1.html')).toBe(false);
    expect(allowed(robots, '/docs/private-1.html?x')).toBe(true);
    expect(allowed('User-agent: *\nDisallow: /\nAllow: /')).toBe(true);
  });

  it('ignores comments, empty rules and unrelated paths, and reads the sitemap', () => {
    expect(allowed('User-agent: *\nDisallow:')).toBe(true);
    expect(allowed('User-agent: *\nDisallow: /admin')).toBe(true);
    expect(allowed('User-agent: * # everyone\nDisallow: / # all')).toBe(false);
    expect(analyzeRobotsTxt('Sitemap: https://a.com/s.xml').sitemapUrl).toBe('https://a.com/s.xml');
  });
});

describe('single-page app fallbacks', () => {
  it.each(['<!doctype html><html>', '<!DOCTYPE HTML>', '\n <HTML lang="en">', '<!-- built --><!doctype html>', '\uFEFF<html>'])(
    'recognizes %j as HTML',
    (body) => expect(looksLikeHtml(body)).toBe(true)
  );
  it('does not mistake text, JSON or XML for HTML', () => {
    for (const body of ['# Site', 'User-agent: *', '{"tools":[]}', '<?xml version="1.0"?><urlset>']) {
      expect(looksLikeHtml(body, 'text/html')).toBe(false);
    }
  });

  it('gives no credit when every path returns the home page', async () => {
    const fetchFn = respond({}, '<!doctype html><html><body>App</body></html>');
    const directives = await discoverAgentDirectives({ pageUrl: 'https://spa.example/', fetchFn });
    expect(directives).toMatchObject({ hasLlmsTxt: false, hasLlmsFullTxt: false, hasRobotsTxt: false, hasSitemapXml: false });
    const manifest = await discoverManifest({ pageUrl: 'https://spa.example/', fetchFn });
    expect(manifest).toMatchObject({ hasManifest: false, hasWellKnownWebmcp: false, isValidJson: false });
  });
});

describe('sitemap locations', () => {
  it('decodes XML entities and CDATA', () => {
    const { locations } = parseSitemapXml(
      '<urlset><url><loc>https://a.com/?a=1&amp;b=2</loc></url><url><loc><![CDATA[ https://a.com/?c=3&d=4 ]]></loc></url></urlset>'
    );
    expect(locations).toEqual(['https://a.com/?a=1&b=2', 'https://a.com/?c=3&d=4']);
    expect(decodeXmlEntities('&#38;&#x26;&amp;lt;&bogus;')).toBe('&&&lt;&bogus;');
  });

  it('skips private addresses listed in a public sitemap', async () => {
    const xml = '<urlset><url><loc>http://169.254.169.254/latest</loc></url><url><loc>http://localhost:3000/</loc></url><url><loc>https://8.8.8.8/ok</loc></url></urlset>';
    const result = await fetchAndParseSitemap('https://8.8.8.8/sitemap.xml', { fetchFn: respond({ '/sitemap.xml': xml }) });
    expect(result.urls).toEqual(['https://8.8.8.8/ok']);
    expect(result.errors).toHaveLength(2);
  });
});

describe('tool data from sites', () => {
  it('drops wrongly typed fields from a manifest and explains why', async () => {
    const body = JSON.stringify({ tools: [{ name: 'x', annotations: { readOnlyHint: 'true', title: 'X' }, inputSchema: [] }] });
    const result = await discoverManifest({ pageUrl: 'https://a.example/', fetchFn: respond({ '/.well-known/mcp.json': body }) });
    expect(result.tools[0]).toMatchObject({ annotations: { title: 'X' }, inputSchema: { type: 'object' } });
    expect(result.tools[0]!.annotations).not.toHaveProperty('readOnlyHint');
    expect(result.errors[0]).toContain('"readOnlyHint" must be true or false, received "true"');
  });

  it('reports names shared by a form and a script, but not a manifest describing a page tool', async () => {
    const tool = (name: string, source: DiscoveredTool['source']): DiscoveredTool => ({ name, source, description: '', inputSchema: { type: 'object' }, discoveredAt: 0 });
    const result = await runMultiSourceDiscovery({
      pageUrl: 'https://a.example/',
      imperativeTools: [tool('submit', 'imperative'), tool('search', 'imperative')],
      inPageDeclarative: { manifestLinks: [], helpLinks: [], originTrialTokens: [], declarativeTools: [tool('submit', 'declarative')] },
      fetchFn: respond({ '/.well-known/mcp.json': JSON.stringify({ tools: [{ name: 'search' }] }) }),
    });
    expect(result.duplicateTools).toEqual([{ name: 'submit', count: 2, sources: ['imperative', 'declarative'] }]);
    expect(result.tools).toHaveLength(2);
  });
});
