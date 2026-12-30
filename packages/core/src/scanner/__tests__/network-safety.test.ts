import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import dgram from 'node:dgram';
import http from 'node:http';
import net, { AddressInfo } from 'node:net';
import { PlaywrightScanner, scanUrl } from '../playwright-scanner.js';
import { batchAudit } from '../batch-scanner.js';
import { lintWebMCP } from '../../linter/linter.js';
import { calculateReadinessScore } from '../../scorer/scorer.js';

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

async function listen(handler: Handler): Promise<{ server: http.Server; url: string }> {
  const server = http.createServer(handler);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

const html = (res: http.ServerResponse, body: string) =>
  res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><html><body>${body}</body></html>`);

describe('Network safety', () => {
  let scanner: PlaywrightScanner;
  let site: { server: http.Server; url: string };
  let other: { server: http.Server; url: string };
  let publicSite: { server: http.Server; url: string };
  const otherRequests: http.IncomingMessage[] = [];
  const siteRequests: http.IncomingMessage[] = [];

  beforeAll(async () => {
    scanner = new PlaywrightScanner({ defaultHydrationWaitMs: 300, allowPrivateNetwork: true });
    other = await listen((req, res) => {
      otherRequests.push(req);
      if (req.url === '/manifest.json') res.writeHead(200).end('{"secret":"internal-data","tools":[]}');
      else html(res, 'internal');
    });
    site = await listen((req, res) => {
      siteRequests.push(req);
      if (req.url === '/third-party') html(res, `<img src="${other.url}/pixel.png"><img src="/own.png">`);
      else if (req.url === '/redirect-out') res.writeHead(302, { Location: `${other.url}/landing` }).end();
      else if (req.url === '/hop') res.writeHead(302, { Location: '/landing' }).end();
      else html(res, 'ok');
    });
    // Stands in for the public internet: an upstream proxy that answers for public-site.invalid
    publicSite = await listen((req, res) => {
      const { pathname } = new URL(req.url!);
      if (pathname === '/redirect-in') res.writeHead(302, { Location: `${other.url}/landing` }).end();
      else if (pathname === '/embeds')
        html(res, `<link rel="model-context" href="${other.url}/manifest.json"><img src="${other.url}/a.png"><iframe src="${other.url}/frame"></iframe>`);
      else if (pathname === '/webrtc') {
        const { searchParams } = new URL(req.url!);
        html(res, `<script>
          const pc = new RTCPeerConnection({ iceServers: [
            { urls: 'stun:127.0.0.1:${searchParams.get('udp')}' },
            { urls: 'turn:127.0.0.1:${searchParams.get('tcp')}?transport=tcp', username: 'u', credential: 'c' },
          ] });
          pc.createDataChannel('x');
          pc.createOffer().then((offer) => pc.setLocalDescription(offer));
        </script>`);
      } else html(res, 'public');
    });
  });

  afterAll(async () => {
    await scanner.close();
    for (const { server } of [site, other, publicSite]) {
      server.closeAllConnections();
      server.close();
    }
  });

  beforeEach(() => {
    otherRequests.length = 0;
    siteRequests.length = 0;
  });

  async function viaPublicInternet<T>(run: () => Promise<T>): Promise<T> {
    const previous = process.env.http_proxy;
    process.env.http_proxy = publicSite.url;
    try {
      return await run();
    } finally {
      if (previous === undefined) delete process.env.http_proxy;
      else process.env.http_proxy = previous;
    }
  }

  it.each([false, true])('sends custom headers to the target origin only (blockMedia: %s)', async (blockMedia) => {
    const result = await scanner.scan({
      url: `${site.url}/third-party`,
      headers: { Authorization: 'Bearer SECRET', Cookie: 'sid=SECRET' },
      blockMedia,
    });
    expect(result.scanFailed).toBeUndefined();

    const page = siteRequests.find((r) => r.url === '/third-party')!;
    expect(page.headers.authorization).toBe('Bearer SECRET');
    expect(page.headers.cookie).toBe('sid=SECRET');
    if (!blockMedia) {
      expect(siteRequests.find((r) => r.url === '/own.png')!.headers.authorization).toBe('Bearer SECRET');
      const pixel = otherRequests.find((r) => r.url === '/pixel.png')!;
      expect(pixel.headers.authorization).toBeUndefined();
    }
  });

  it('drops custom headers when the target redirects to another origin, and says so', async () => {
    const result = await scanner.scan({ url: `${site.url}/redirect-out`, headers: { Authorization: 'Bearer SECRET' } });
    const landing = otherRequests.find((r) => r.url === '/landing')!;
    expect(landing.headers.authorization).toBeUndefined();
    expect(result.scanErrors.join()).toContain('Custom headers were not sent');
  });

  it('keeps custom headers across a same-origin redirect', async () => {
    await scanner.scan({ url: `${site.url}/hop`, headers: { Authorization: 'Bearer SECRET' } });
    expect(siteRequests.find((r) => r.url === '/landing')!.headers.authorization).toBe('Bearer SECRET');
  });

  it('does not let a public page redirect into the private network', async () => {
    const result = await viaPublicInternet(() => scanner.scan('http://public-site.invalid/redirect-in'));
    expect(result.scanFailed).toBe(true);
    expect(result.scanErrors[0]).toBe('Scan failed: Private or reserved addresses are not allowed');
    expect(result.scanErrors[1]).toContain(`redirected to ${other.url}/landing`);
    expect(otherRequests).toHaveLength(0);
  });

  it('does not load private subresources, iframes or manifests for a public page', async () => {
    const result = await viaPublicInternet(() => scanner.scan('http://public-site.invalid/embeds'));
    expect(result.httpStatus).toBe(200);
    expect(otherRequests).toHaveLength(0);
    expect(JSON.stringify(result)).not.toContain('internal-data');
    expect(result.scanErrors.join()).toContain('Blocked page requests to private or reserved addresses: 127.0.0.1');
  });

  it('does not let a page reach private addresses over WebRTC', async () => {
    let contacts = 0;
    const udp = dgram.createSocket('udp4').on('message', () => contacts++);
    const tcp = net.createServer((socket) => {
      contacts++;
      socket.destroy();
    });
    await new Promise<void>((r) => udp.bind(0, '127.0.0.1', r));
    await new Promise<void>((r) => tcp.listen(0, '127.0.0.1', r));
    const ports = `udp=${udp.address().port}&tcp=${(tcp.address() as AddressInfo).port}`;

    const result = await viaPublicInternet(() =>
      scanner.scan({ url: `http://public-site.invalid/webrtc?${ports}`, hydrationWaitMs: 2500 })
    );
    udp.close();
    tcp.close();
    expect(result.httpStatus).toBe(200);
    expect(contacts).toBe(0);
  });

  it('refuses private targets by default, and file URLs always', async () => {
    const blocked = await scanUrl(site.url);
    expect(blocked.scanErrors).toEqual(['Scan failed: Private or reserved addresses are not allowed']);
    expect(blocked.scanFailed).toBe(true);
    expect(siteRequests).toHaveLength(0);

    const file = await scanner.scan('file:///etc/hostname');
    expect(file.scanFailed).toBe(true);
    expect(file.scanErrors[0]).toContain('Only http:// and https://');
  });

  it('scores an unreachable page 0 and explains the connection error', async () => {
    const closed = await listen(() => {});
    await new Promise((r) => closed.server.close(r));
    const result = await scanUrl(closed.url, { defaultTimeoutMs: 3000, allowPrivateNetwork: true });
    expect(result.scanFailed).toBe(true);
    expect(result.scanErrors[0]).toContain('ECONNREFUSED');

    const lint = await lintWebMCP(result);
    expect(lint.skipped).toBe(true);
    const report = calculateReadinessScore(result, lint, { passingScore: 0 });
    expect(report).toMatchObject({ overallScore: 0, grade: 'F', passed: false, scanFailed: true });
  });

  it('explains how to install a missing browser', async () => {
    const result = await scanUrl({ url: site.url, allowPrivateNetwork: true, executablePath: '/nonexistent/chrome' });
    expect(result.scanFailed).toBe(true);
    expect(result.scanErrors[0]).toContain('npx playwright install');
  });

  it('reports a sitemap that cannot be loaded instead of ignoring it', async () => {
    const result = await batchAudit({
      urls: [site.url],
      sitemapUrl: 'http://127.0.0.1:1/sitemap.xml',
      scannerOptions: { allowPrivateNetwork: true },
    });
    expect(result.passed).toBe(false);
    expect(result.errors[0]!.url).toContain('sitemap.xml');
  });
});
