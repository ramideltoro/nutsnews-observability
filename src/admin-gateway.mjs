import { createPrivateKey, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { request } from 'node:https';
import { pipeline } from 'node:stream';

const originHost = 'vps.nutsnews.com';
const forwardingHeaders = [
  'accept', 'accept-encoding', 'content-length', 'content-type', 'if-modified-since', 'if-none-match',
  'next-action', 'next-router-prefetch', 'next-router-segment-prefetch', 'next-router-state-tree',
  'next-url', 'origin', 'rsc', 'x-deployment-id',
];
const privateHeaders = {
  'cache-control': 'private, no-store, max-age=0',
  'cdn-cache-control': 'no-store',
  'cloudflare-cdn-cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-robots-tag': 'noindex, nofollow, noarchive',
};
const connectionHeaders = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'set-cookie',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
]);

export function isAdminPath(pathname) {
  return pathname === '/admin' || pathname.startsWith('/admin/');
}

function isAdminAsset(pathname) {
  return pathname.startsWith('/_next/static/') ||
    ['/api/runtime-config', '/favicon.ico', '/icon.png', '/apple-icon.png'].includes(pathname);
}

export function createAdminGateway({ keyFile, publicOrigin, email, send = request }) {
  const key = createPrivateKey({ key: readFileSync(keyFile), type: 'pkcs8', format: 'der' });
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    throw new Error('The Admin gateway requires a P-256 signing key');
  }

  return function forward(req, res, url) {
    const admin = isAdminPath(url.pathname);
    if (!admin && !isAdminAsset(url.pathname)) return false;

    if (!['GET', 'HEAD'].includes(req.method) &&
        !(admin && req.method === 'POST' && req.headers.origin === publicOrigin)) {
      res.writeHead(403, privateHeaders).end();
      return true;
    }

    const headers = Object.fromEntries(forwardingHeaders
      .filter(name => req.headers[name] !== undefined)
      .map(name => [name, req.headers[name]]));
    headers.host = originHost;
    if (admin) {
      const payload = Buffer.from(JSON.stringify({
        aud: publicOrigin,
        email,
        exp: Date.now() + 30_000,
        method: req.method,
        pathname: url.pathname,
      })).toString('base64url');
      const signature = sign('sha256', Buffer.from(payload), { key, dsaEncoding: 'ieee-p1363' });
      headers.authorization = `NutsNewsPortal ${payload}.${signature.toString('base64url')}`;
    }

    const upstream = send({
      hostname: '127.0.0.1',
      servername: originHost,
      port: 443,
      method: req.method,
      path: url.pathname + url.search,
      headers,
      signal: AbortSignal.timeout(60_000),
    }, (response) => {
      const responseHeaders = Object.fromEntries(Object.entries(response.headers)
        .filter(([name]) => !connectionHeaders.has(name)));
      for (const name of ['location', 'x-action-redirect']) {
        if (typeof responseHeaders[name] === 'string') {
          responseHeaders[name] = responseHeaders[name].replace(/^https:\/\/vps\.nutsnews\.com(?=\/|$)/, publicOrigin);
        }
      }

      res.writeHead(response.statusCode, { ...responseHeaders, ...privateHeaders });
      pipeline(response, res, () => {});
    });
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502, privateHeaders).end('Admin service temporarily unavailable');
      else res.destroy();
    });
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
    return true;
  };
}
