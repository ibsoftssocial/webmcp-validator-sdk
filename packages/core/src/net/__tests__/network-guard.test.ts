import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import { createGuardedFetch, isPrivateAddress, isPrivateHostname, NetworkGuard, parseHttpUrl } from '../index.js';
import { upstreamProxyFor } from '../guard-proxy.js';

describe('isPrivateAddress', () => {
  it.each([
    '127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1',
    '0.0.0.0', '255.255.255.255', '::', '::1', 'fe80::1', 'fe80::1%eth0', 'fd00:ec2::254', 'ff02::1',
    '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:10.0.0.1', '64:ff9b::a9fe:a9fe', '2002:7f00:1::', '2001:db8::1',
  ])('treats %s as private', (ip) => expect(isPrivateAddress(ip)).toBe(true));

  it.each(['8.8.8.8', '172.32.0.1', '172.15.0.1', '192.169.0.1', '100.128.0.1', '2606:4700:4700::1111', '::ffff:8.8.8.8', '64:ff9b::808:808'])(
    'treats %s as public',
    (ip) => expect(isPrivateAddress(ip)).toBe(false)
  );

  it('recognizes localhost names and URL-normalized number forms', () => {
    expect(isPrivateHostname('LOCALHOST')).toBe(true);
    expect(isPrivateHostname('app.localhost.')).toBe(true);
    expect(isPrivateHostname(new URL('http://2130706433/').hostname)).toBe(true);
    expect(isPrivateHostname(new URL('http://0x7f.1/').hostname)).toBe(true);
    expect(isPrivateHostname(new URL('http://[::1]/').hostname)).toBe(true);
    expect(isPrivateHostname('example.com')).toBe(false);
  });
});

describe('NetworkGuard', () => {
  it.each(['file:///etc/passwd', 'ftp://example.com/', 'javascript:alert(1)', 'data:text/html,hi', 'example.com'])(
    'refuses %s',
    (url) => expect(() => parseHttpUrl(url)).toThrow(/Only http|not a valid URL/)
  );

  it('refuses a private target unless allowPrivateNetwork is set', async () => {
    for (const url of ['http://localhost:3000', 'http://192.168.1.1', 'http://169.254.169.254/latest/meta-data']) {
      await expect(NetworkGuard.forTarget(url)).rejects.toThrow('Private or reserved addresses are not allowed');
      expect((await NetworkGuard.forTarget(url, { allowPrivateNetwork: true })).allowPrivate).toBe(true);
    }
  });

  it('gives a public target no private access, even with allowPrivateNetwork', async () => {
    const guard = await NetworkGuard.forTarget('https://93.184.215.14/', { allowPrivateNetwork: true });
    expect(guard.allowPrivate).toBe(false);
  });

  it('keeps a public target out of the private network', async () => {
    const guard = await NetworkGuard.forTarget('https://93.184.215.14/');
    expect(guard.allowPrivate).toBe(false);
    expect(await guard.allowsUrl('http://127.0.0.1/')).toBe(false);
    expect(await guard.allowsUrl('http://localhost/')).toBe(false);
    expect(await guard.allowsUrl('file:///etc/passwd')).toBe(false);
    expect(await guard.allowsUrl('https://8.8.8.8/')).toBe(true);
  });

  it('checks the address at connection time, not only the name', async () => {
    const guard = await NetworkGuard.forTarget('https://93.184.215.14/');
    const error = await new Promise<Error | null>((resolve) =>
      guard.lookup('localhost', { all: true }, (err) => resolve(err))
    );
    expect(error?.message).toContain('Private or reserved');
  });
});

describe('createGuardedFetch', () => {
  let server: http.Server;
  let base: string;
  let hits: string[] = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      hits.push(req.url!);
      if (req.url === '/redirect') res.writeHead(302, { Location: '/ok' }).end();
      else if (req.url === '/to-file') res.writeHead(302, { Location: 'file:///etc/passwd' }).end();
      else if (req.url === '/loop') res.writeHead(302, { Location: '/loop' }).end();
      else res.writeHead(200, { 'Content-Type': 'text/plain' }).end('hello');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise((r) => server.close(r)));

  it('fetches and follows redirects for a private target', async () => {
    const guardedFetch = createGuardedFetch(await NetworkGuard.forTarget(base, { allowPrivateNetwork: true }));
    const res = await guardedFetch(`${base}/redirect`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/plain');
    expect(await res.text()).toBe('hello');
    await expect(guardedFetch(`${base}/to-file`)).rejects.toThrow('Only http');
    await expect(guardedFetch(`${base}/loop`)).rejects.toThrow('Too many redirects');
  });

  it('never contacts a private address on behalf of a public target', async () => {
    hits = [];
    const guardedFetch = createGuardedFetch(await NetworkGuard.forTarget('https://93.184.215.14/'));
    await expect(guardedFetch(`${base}/secret`)).rejects.toThrow('Private or reserved');
    await expect(guardedFetch(`${base.replace('127.0.0.1', 'localhost')}/secret`)).rejects.toThrow('Private or reserved');
    expect(hits).toEqual([]);
  });
});

describe('upstreamProxyFor', () => {
  it('honors the system proxy settings and NO_PROXY', () => {
    const env = { HTTPS_PROXY: 'http://proxy.corp:3128', NO_PROXY: '.internal.corp,skip.com' } as NodeJS.ProcessEnv;
    expect(upstreamProxyFor('https:', 'example.com', env)?.hostname).toBe('proxy.corp');
    expect(upstreamProxyFor('http:', 'example.com', env)).toBeNull();
    expect(upstreamProxyFor('https:', 'app.internal.corp', env)).toBeNull();
    expect(upstreamProxyFor('https:', 'www.skip.com', env)).toBeNull();
    expect(upstreamProxyFor('https:', 'localhost', env)).toBeNull();
  });
});
