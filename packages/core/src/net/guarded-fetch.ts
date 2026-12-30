import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';
import { NetworkGuard, NetworkGuardOptions, parseHttpUrl } from './network-guard.js';

const MAX_REDIRECTS = 10;
const MAX_BODY_BYTES = 50 * 1024 * 1024;

function decodeBody(body: Buffer, encoding: string): Buffer {
  const options = { maxOutputLength: MAX_BODY_BYTES };
  switch (encoding.trim().toLowerCase()) {
    case 'gzip':
    case 'x-gzip':
      return zlib.gunzipSync(body, options);
    case 'deflate':
      return zlib.inflateSync(body, options);
    case 'br':
      return zlib.brotliDecompressSync(body, options);
    default:
      return body;
  }
}

function requestOnce(
  url: URL,
  guard: NetworkGuard,
  headers: Record<string, string>,
  signal?: AbortSignal
): Promise<{ status: number; statusText: string; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const client = url.protocol === 'https:' ? https : http;
    const req = client.request(url, { headers, lookup: guard.lookup, signal }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          req.destroy(new Error(`Response from ${url.href} is larger than ${MAX_BODY_BYTES} bytes`));
          return;
        }
        chunks.push(chunk);
      });
      res.on('error', reject);
      res.on('end', () =>
        resolve({
          status: res.statusCode ?? 0,
          statusText: res.statusMessage ?? '',
          headers: res.headers,
          body: Buffer.concat(chunks),
        })
      );
    });
    req.on('error', reject);
    req.end();
  });
}

/**
 * Creates a GET-only fetch that applies a NetworkGuard to the URL and to every redirect hop.
 */
export function createGuardedFetch(guard: NetworkGuard): typeof fetch {
  const guardedFetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    let url = parseHttpUrl(input instanceof Request ? input.url : String(input));
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    const signal = init.signal ?? undefined;

    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      guard.assertHost(url.hostname);
      const res = await requestOnce(url, guard, headers, signal);

      const location = res.headers.location;
      if (location && [301, 302, 303, 307, 308].includes(res.status)) {
        url = parseHttpUrl(new URL(location, url).href);
        continue;
      }

      const responseHeaders = new Headers();
      const contentType = res.headers['content-type'];
      if (contentType) responseHeaders.set('content-type', contentType);
      const hasBody = ![204, 205, 304].includes(res.status);
      const body = hasBody ? decodeBody(res.body, res.headers['content-encoding'] ?? '') : null;
      return new Response(body as BodyInit | null, {
        status: res.status,
        statusText: res.statusText,
        headers: responseHeaders,
      });
    }
    throw new Error(`Too many redirects while fetching ${url.href}`);
  };
  return guardedFetch as typeof fetch;
}

/** Default fetch for probes that start from a page or sitemap URL */
export async function guardedFetchFor(
  url: string,
  options?: NetworkGuardOptions
): Promise<typeof fetch> {
  return createGuardedFetch(await NetworkGuard.forTarget(url, options));
}
