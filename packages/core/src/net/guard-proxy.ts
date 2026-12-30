import http from 'node:http';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import { BlockedAddressError, NetworkGuard, PRIVATE_ADDRESS_MESSAGE } from './network-guard.js';

export interface GuardProxy {
  /** Proxy URL to hand to the browser */
  server: string;
  /** Hosts refused by the guard */
  blockedHosts: Set<string>;
  /** Last connection failure per host:port, used to explain navigation errors */
  failures: Map<string, string>;
  close(): Promise<void>;
}

const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'proxy-authorization']);

/** Reads the system proxy that applies to a destination, so scans still work behind a corporate proxy */
export function upstreamProxyFor(protocol: 'http:' | 'https:', hostname: string, env = process.env): URL | null {
  const value =
    protocol === 'https:' ? env.https_proxy || env.HTTPS_PROXY : env.http_proxy || env.HTTP_PROXY;
  if (!value) return null;

  const host = hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host === '[::1]' || host.startsWith('127.')) return null;
  for (const raw of (env.no_proxy || env.NO_PROXY || '').split(',')) {
    const rule = raw.trim().toLowerCase().replace(/^\*?\./, '').replace(/:\d+$/, '');
    if (rule && (rule === '*' || host === rule || host.endsWith(`.${rule}`))) return null;
  }

  try {
    const proxy = new URL(value.includes('://') ? value : `http://${value}`);
    return proxy.protocol === 'http:' ? proxy : null;
  } catch {
    return null;
  }
}

function proxyAuthHeader(proxy: URL): Record<string, string> {
  if (!proxy.username) return {};
  const credentials = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
  return { 'Proxy-Authorization': `Basic ${Buffer.from(credentials).toString('base64')}` };
}

/**
 * Starts a loopback HTTP proxy that applies a NetworkGuard to every connection the browser makes.
 *
 * Filtering at the connection covers navigations, redirects, subresources, iframes and WebSockets,
 * and checks the exact address being connected to. Playwright's page.route() cannot do this
 * because it does not see redirect hops.
 */
export async function startGuardProxy(guard: NetworkGuard): Promise<GuardProxy> {
  const blockedHosts = new Set<string>();
  const failures = new Map<string, string>();
  const sockets = new Set<Duplex>();
  const agent = new http.Agent({ keepAlive: true });

  const track = <T extends Duplex>(socket: T): T => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    return socket;
  };

  const recordFailure = (host: string, port: number, err: any) => {
    if (err instanceof BlockedAddressError) blockedHosts.add(host);
    const cause = err?.errors?.[0] ?? err; // AggregateError when several addresses were tried
    failures.set(`${host}:${port}`, cause?.message || cause?.code || String(err));
  };

  // A name behind a corporate proxy is resolved by that proxy, so check it separately when we can
  const assertViaUpstream = async (url: string, hostname: string) => {
    guard.assertHost(hostname);
    if (!(await guard.allowsUrl(url))) {
      throw new BlockedAddressError(PRIVATE_ADDRESS_MESSAGE);
    }
  };

  const server = http.createServer(async (req, res) => {
    let host = '';
    let port = 80;
    const fail = (err: unknown) => {
      recordFailure(host, port, err);
      // Closing the socket makes the browser report a network error, not a page with a proxy status
      res.destroy();
    };

    try {
      const url = new URL(req.url ?? '');
      host = url.hostname;
      port = Number(url.port) || 80;

      const headers: http.OutgoingHttpHeaders = {};
      for (const [name, value] of Object.entries(req.headers)) {
        if (!HOP_BY_HOP.has(name)) headers[name] = value;
      }

      const upstreamProxy = upstreamProxyFor('http:', host);
      if (upstreamProxy) {
        await assertViaUpstream(url.href, host);
        Object.assign(headers, proxyAuthHeader(upstreamProxy));
      } else {
        guard.assertHost(host);
      }

      const upstream = http.request(
        {
          method: req.method,
          headers,
          agent,
          insecureHTTPParser: true,
          ...(upstreamProxy
            ? { host: upstreamProxy.hostname, port: Number(upstreamProxy.port) || 80, path: url.href }
            : {
                host: host.replace(/^\[|\]$/g, ''),
                port,
                path: `${url.pathname}${url.search}`,
                lookup: guard.lookup,
              }),
        },
        (upstreamRes) => {
          try {
            const rawHeaders: string[] = [];
            for (let i = 0; i < upstreamRes.rawHeaders.length; i += 2) {
              const name = upstreamRes.rawHeaders[i]!;
              if (!HOP_BY_HOP.has(name.toLowerCase())) rawHeaders.push(name, upstreamRes.rawHeaders[i + 1]!);
            }
            res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.statusMessage, rawHeaders);
            upstreamRes.on('error', () => res.destroy());
            upstreamRes.pipe(res);
          } catch (err) {
            upstreamRes.destroy();
            fail(err);
          }
        }
      );
      upstream.on('error', fail);
      res.on('close', () => {
        if (!res.writableFinished) upstream.destroy();
      });
      req.pipe(upstream);
    } catch (err) {
      fail(err);
    }
  });

  server.on('connection', track);
  server.on('clientError', (_err, socket) => socket.destroy());

  server.on('connect', async (req: http.IncomingMessage, client: Duplex, head: Buffer) => {
    let host = '';
    let port = 443;
    client.on('error', () => client.destroy());
    const fail = (err: unknown) => {
      recordFailure(host, port, err);
      client.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
    };

    try {
      const url = new URL(`http://${req.url}`);
      host = url.hostname;
      port = Number(url.port) || 80; // URL drops an explicit :80

      const upstreamProxy = upstreamProxyFor('https:', host);
      const open = (upstream: Duplex, upstreamHead?: Buffer) => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (upstreamHead?.length) client.write(upstreamHead);
        if (head.length) upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
        upstream.on('close', () => client.destroy());
        client.on('close', () => upstream.destroy());
      };

      if (upstreamProxy) {
        await assertViaUpstream(url.href, host);
        const tunnel = http.request({
          host: upstreamProxy.hostname,
          port: Number(upstreamProxy.port) || 80,
          method: 'CONNECT',
          path: `${host}:${port}`,
          headers: { Host: `${host}:${port}`, ...proxyAuthHeader(upstreamProxy) },
        });
        tunnel.on('error', fail);
        tunnel.on('connect', (tunnelRes, socket, tunnelHead) => {
          track(socket).on('error', () => client.destroy());
          if (tunnelRes.statusCode === 200) {
            open(socket, tunnelHead);
          } else {
            socket.destroy();
            fail(new Error(`Upstream proxy refused the connection (HTTP ${tunnelRes.statusCode})`));
          }
        });
        tunnel.end();
        return;
      }

      guard.assertHost(host);
      const upstream = track(
        net.connect({ host: host.replace(/^\[|\]$/g, ''), port, lookup: guard.lookup })
      );
      let connected = false;
      upstream.on('connect', () => {
        connected = true;
        open(upstream);
      });
      upstream.on('error', (err) => (connected ? client.destroy() : fail(err)));
    } catch (err) {
      fail(err);
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as net.AddressInfo;

  return {
    server: `http://127.0.0.1:${port}`,
    blockedHosts,
    failures,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const socket of sockets) socket.destroy();
        agent.destroy();
      }),
  };
}
