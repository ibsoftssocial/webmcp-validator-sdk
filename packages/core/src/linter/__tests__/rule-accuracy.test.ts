import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import { lintWebMCP } from '../linter.js';
import { PlaywrightScanner } from '../../scanner/playwright-scanner.js';
import { calculateReadinessScore } from '../../scorer/scorer.js';
import { ALL_BUILTIN_RULES } from '../rules/index.js';
import { DiscoveredTool, WebMCPDetectionResult } from '../../types/index.js';

function detection(tool: Partial<DiscoveredTool>): WebMCPDetectionResult {
  return {
    url: 'https://example.com', scannedAt: 0, durationMs: 0, hasNavigatorModelContext: true, imperativeDetected: true,
    declarativeDetected: false, hasLlmsTxt: true, scanErrors: [],
    tools: [{ name: 'search', description: 'Searches the catalog', inputSchema: { type: 'object' }, source: 'imperative', discoveredAt: 0, ...tool }],
  };
}
const findingsFor = async (rule: string, tool: Partial<DiscoveredTool>) =>
  (await lintWebMCP(detection(tool), { includeRules: [rule] })).findings;

describe('BP-001 schemas', () => {
  it.each([
    ['anyOf', { anyOf: [{ type: 'string' }, { type: 'number' }] }],
    ['enum', { enum: ['a', 'b'] }],
    ['const', { const: 0 }],
    ['$ref', { $ref: '#/$defs/x' }],
    ['a type list', { type: ['string', 'null'] }],
    ['true', true],
  ])('accepts a property defined with %s', async (_name, prop) => {
    expect(await findingsFor('BP-001', { inputSchema: { type: 'object', properties: { p: prop } } })).toEqual([]);
  });

  it('still reports a property with no constraint and an undefined required field', async () => {
    expect(await findingsFor('BP-001', { inputSchema: { type: 'object', properties: { p: { description: 'x' } } } })).toHaveLength(1);
    expect(await findingsFor('BP-001', { inputSchema: { type: 'object', properties: {}, required: ['q'] } })).toHaveLength(1);
  });
});

describe('SEC-001 names', () => {
  it.each(['delete_account', 'delete-account', 'deleteAccount', 'DeleteAccount', 'checkout', 'cart.remove', 'admin.deleteUser'])(
    'flags %s',
    async (name) => expect(await findingsFor('SEC-001', { name })).toHaveLength(1)
  );
  it.each(['search', 'deleted_items', 'updates_feed', 'payments', 'postcode_lookup', 'get_order'])('does not flag %s', async (name) =>
    expect(await findingsFor('SEC-001', { name })).toEqual([])
  );
  it('believes readOnlyHint for noun uses such as order_history, but not for delete', async () => {
    const annotations = { readOnlyHint: true };
    expect(await findingsFor('SEC-001', { name: 'order_history', annotations })).toEqual([]);
    expect(await findingsFor('SEC-001', { name: 'delete_history', annotations })).toHaveLength(1);
  });
});

it('no rule links to the removed spec pages', () => {
  for (const rule of ALL_BUILTIN_RULES) {
    expect(rule.docsUrl, rule.id).not.toContain('webmachinelearning/webmcp/blob');
  }
});

describe('IMP-002 and annotations on a live page', () => {
  let server: http.Server;
  let scanner: PlaywrightScanner;
  const pages: Record<string, string> = {
    '/twice': `navigator.modelContext.registerTool({name:'search',description:'A'});navigator.modelContext.registerTool({name:'search',description:'B'})`,
    '/both-apis': `const t={name:'search',description:'A'};navigator.modelContext.registerTool(t);document.modelContext.registerTool(t)`,
    '/remount': `const c=new AbortController();navigator.modelContext.registerTool({name:'search'},{signal:c.signal});c.abort();navigator.modelContext.registerTool({name:'search'});navigator.modelContext.unregisterTool('search');navigator.modelContext.registerTool({name:'search'})`,
    '/bad-annotation': `navigator.modelContext.registerTool({name:'search',description:'A',annotations:{readOnlyHint:'true'},inputSchema:[]})`,
  };
  const scan = (path: string) => scanner.scan(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`);

  beforeAll(async () => {
    scanner = new PlaywrightScanner({ allowPrivateNetwork: true });
    server = http.createServer((req, res) =>
      pages[req.url!]
        ? res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><script>${pages[req.url!]}</script>`)
        : res.writeHead(404).end()
    );
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  });
  afterAll(async () => {
    await scanner.close();
    server.close();
  });

  it.each([['/twice', 1], ['/both-apis', 0], ['/remount', 0]] as const)('%s gives %i duplicate finding(s)', async (path, expected) => {
    const result = await scan(path);
    expect(result.tools).toHaveLength(1);
    expect((await lintWebMCP(result, { includeRules: ['IMP-002'] })).findings).toHaveLength(expected);
  });

  it('completes the audit when an annotation has the wrong type', async () => {
    const result = await scan('/bad-annotation');
    expect(result.scanErrors.join()).toContain('"readOnlyHint" must be true or false');
    expect(calculateReadinessScore(result, await lintWebMCP(result)).toolCount).toBe(1);
  });
});
