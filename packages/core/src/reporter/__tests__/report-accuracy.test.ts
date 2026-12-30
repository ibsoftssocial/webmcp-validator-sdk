import { describe, it, expect } from 'vitest';
import { generateBatchReport, generateReport, normalizeReportFormat } from '../index.js';
import { BatchAuditResult, WebMCPReadinessReport } from '../../types/index.js';

function report(url: string, overrides: Partial<WebMCPReadinessReport> = {}): WebMCPReadinessReport {
  return {
    url, timestamp: 0, overallScore: 50, grade: 'F', passed: true, passingScore: 10, categories: {}, tools: [], toolCount: 0,
    findings: [{ ruleId: 'TQ-002', title: 'T', message: `Problem on ${url}`, severity: 'error', category: 'tool-quality' }],
    summary: { totalFindings: 1, errorCount: 1, warningCount: 0, infoCount: 0, hasNavigatorModelContext: false, hasLlmsTxt: false },
    ...overrides,
  };
}

const batch: BatchAuditResult = {
  timestamp: 0, durationMs: 0, totalUrls: 3, successfulAudits: 2, failedAudits: 1, averageScore: 50, overallGrade: 'F', passed: false,
  passingScore: 70, reports: [report('https://a.com/1'), report('https://a.com/2')],
  errors: [{ url: 'https://a.com/3', error: 'connect ECONNREFUSED <x>' }],
  summary: { totalToolsDiscovered: 0, uniqueTools: [], totalFindings: 2, errorCount: 2, warningCount: 0, infoCount: 0, categoryAverages: {} },
};

describe('batch reports', () => {
  it('SARIF attributes each finding to its own page and lists failed pages', () => {
    const [run] = JSON.parse(generateBatchReport(batch, 'sarif')).runs;
    expect(run.results.map((r: any) => r.locations[0].physicalLocation.artifactLocation.uri)).toEqual(['https://a.com/1', 'https://a.com/2']);
    expect(run.invocations[0].executionSuccessful).toBe(false);
    expect(run.invocations[0].toolExecutionNotifications[0].message.text).toContain('https://a.com/3');
  });

  it('JUnit includes failed pages, names each page, and has matching totals', () => {
    const xml = generateBatchReport(batch, 'junit');
    expect(xml).toContain('name="Load https://a.com/3"');
    expect(xml).toContain('ECONNREFUSED &lt;x&gt;');
    expect(xml).toContain('(https://a.com/2)');
    const total = (attr: string) => Number(xml.match(new RegExp(`<testsuites [^>]*${attr}="(\\d+)"`))![1]);
    expect(total('tests')).toBe(xml.match(/<testcase /g)!.length);
    expect(total('errors')).toBe(xml.match(/<error /g)!.length);
  });

  it('Markdown and HTML show the real threshold', () => {
    expect(generateBatchReport(batch, 'markdown')).toContain('Score ≥ 70 required');
    expect(generateBatchReport(batch, 'html')).toContain('FAILED (threshold 70)');
  });
});

describe('Markdown reports', () => {
  it('shows the configured threshold', () => {
    expect(generateReport(report('https://a.com'), 'markdown')).toContain('Passed (Score ≥ 10)');
  });

  it('neutralizes table breaks, HTML and links from the scanned site', () => {
    const md = generateReport(
      report('https://a.com', {
        tools: [{ name: 'a`|b', description: 'x | y\n<img src=x onerror=1> ![p](http://evil)', inputSchema: {}, source: 'imperative', discoveredAt: 0 }],
      }),
      'markdown'
    );
    const row = md.split('\n').find((line) => line.startsWith("| `a'"))!;
    expect(row.replace(/\\\|/g, '').split('|')).toHaveLength(7);
    expect(md).not.toContain('<img');
    expect(md).not.toContain('![p](');
  });

  it('says so when the linter was skipped or the page never loaded', () => {
    const base = report('https://a.com');
    const skipped = { ...base, findings: [], scanFailed: true, passed: false, scanErrors: ['ENOTFOUND'], summary: { ...base.summary, lintSkipped: true } };
    const md = generateReport(skipped, 'markdown');
    expect(md).toContain('could not be loaded');
    expect(md).toContain('Linter rules were not run');
    expect(md).not.toContain('Zero findings');
    expect(generateReport(skipped, 'junit')).toContain('<skipped />');
    expect(JSON.parse(generateReport(skipped, 'sarif')).runs[0].invocations[0].executionSuccessful).toBe(false);
  });
});

it('resolves format aliases', () => {
  expect(['md', 'XML', 'markdown', 'pretty'].map(normalizeReportFormat)).toEqual(['markdown', 'junit', 'markdown', 'pretty']);
  expect(normalizeReportFormat('pdf')).toBeUndefined();
});
