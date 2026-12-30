import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MockServer, startMockServer } from '@webmcp-validator/core';

const CLI_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dist/index.js');

function cli(args: string[], env: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile('node', [CLI_PATH, ...args], { env: { ...process.env, ...env }, maxBuffer: 1e8 }, (err, stdout, stderr) =>
      resolve({ code: err ? Number(err.code) : 0, stdout, stderr })
    );
  });
}

describe.concurrent('CLI gates and output', () => {
  let server: MockServer;
  let dir: string;
  let unreachable: string;

  beforeAll(async () => {
    server = await startMockServer({ port: 0 });
    const closed = await startMockServer({ port: 0 });
    unreachable = closed.getUrl('/');
    await closed.stop();
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'webmcp-cli-gates-'));
  });
  afterAll(async () => {
    await server.stop();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('exits 1 with the reason when a page cannot be loaded', async () => {
    const { code, stdout, stderr } = await cli(['scan', '--allow-private-network', unreachable]);
    expect(code).toBe(1);
    expect(stderr).toContain('ECONNREFUSED');
    expect(stdout).not.toContain('Overall Score');
  }, 30000);

  it('keeps JSON output valid when a page cannot be loaded', async () => {
    const { code, stdout } = await cli(['scan', '--allow-private-network', unreachable, '--format', 'json']);
    expect(code).toBe(1);
    expect(JSON.parse(stdout)).toMatchObject({ scanFailed: true, readiness: { overallScore: 0, passed: false } });
  }, 30000);

  it('applies --fail-under with --no-lint', async () => {
    const { code, stdout } = await cli(['scan', '--allow-private-network', server.getUrl('/legacy'), '--no-lint', '--fail-under', '95', '--format', 'json']);
    expect(code).toBe(1);
    expect(JSON.parse(stdout).lint).toBeUndefined();
  }, 30000);

  it.each([
    ['--fail-under', 'eighty'],
    ['--fail-under', '101'],
    ['--timeout', 'soon'],
    ['--format', 'pdf'],
  ])('rejects %s %s', async (flag, value) => {
    const { code, stderr } = await cli(['scan', '--allow-private-network', server.getUrl('/perfect'), flag, value]);
    expect(code).toBe(1);
    expect(stderr).toContain(flag);
  }, 30000);

  it('refuses file URLs, even with --allow-private-network', async () => {
    const { code, stderr } = await cli(['scan', '--allow-private-network', 'file:///etc/hostname']);
    expect(code).toBe(1);
    expect(stderr).toContain('Only http:// and https://');
  }, 30000);

  it.each(['http://192.168.1.1', 'http://localhost:3000', 'http://127.0.0.1', 'http://10.0.0.5', 'http://169.254.169.254/latest/meta-data', 'http://[::1]:3000'])(
    'blocks %s by default',
    async (url) => {
      const { code, stdout, stderr } = await cli(['scan', url]);
      expect(code).toBe(1);
      expect(stderr.split('\n')).toContain('Scan failed: Private or reserved addresses are not allowed');
      expect(stderr).toContain('--allow-private-network');
      expect(stdout).not.toContain('Score');
    },
    30000
  );

  it('blocks private addresses in batch and sitemap audits by default', async () => {
    const pages = await cli(['batch', server.getUrl('/perfect'), '--format', 'json']);
    expect(pages.code).toBe(1);
    expect(JSON.parse(pages.stdout).errors[0].error).toBe('Scan failed: Private or reserved addresses are not allowed');
    const sitemap = await cli(['batch', '--sitemap', server.getUrl('/sitemap.xml')]);
    expect(sitemap.code).toBe(1);
    expect(sitemap.stderr).toContain('Private or reserved addresses are not allowed');
    expect(sitemap.stderr).toContain('--allow-private-network');
  }, 30000);

  it.each([['md', '# WebMCP'], ['xml', '<?xml']])('writes the right file for --format %s', async (format, start) => {
    const out = path.join(dir, `report-${format}.txt`);
    await cli(['scan', '--allow-private-network', server.getUrl('/legacy'), '--format', format, '-o', out]);
    expect(await fs.readFile(out, 'utf8')).toContain(start);
  }, 30000);

  it('writes the job summary for every format', async () => {
    const summary = path.join(dir, 'summary.md');
    await cli(['scan', '--allow-private-network', server.getUrl('/legacy'), '--format', 'sarif'], { GITHUB_STEP_SUMMARY: summary });
    expect(await fs.readFile(summary, 'utf8')).toContain('# WebMCP AI Readiness Audit Report');
  }, 30000);

  it('prints valid batch JSON below the threshold, and exits 1', async () => {
    const { code, stdout, stderr } = await cli(['batch', '--allow-private-network', server.getUrl('/legacy'), '--fail-under', '95', '--format', 'json']);
    expect(code).toBe(1);
    expect(JSON.parse(stdout).passed).toBe(false);
    expect(stderr).toContain('below threshold');
  }, 30000);

  it('exits 1 when any batch page cannot be loaded', async () => {
    const { code, stdout } = await cli(['batch', '--allow-private-network', server.getUrl('/legacy'), unreachable, '--format', 'json']);
    expect(code).toBe(1);
    expect(JSON.parse(stdout).errors).toHaveLength(1);
  }, 30000);
});
