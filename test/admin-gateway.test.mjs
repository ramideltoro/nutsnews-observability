import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { once } from 'node:events';
import test from 'node:test';
import { createAdminGateway } from '../src/admin-gateway.mjs';

test('Admin gateway signs its own loopback requests and keeps browser credentials private', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nutsnews-admin-gateway-'));
  const file = join(dir, 'key');
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  writeFileSync(file, privateKey.export({ type: 'pkcs8', format: 'der' }));
  const publicOrigin = 'https://observability.nutsnews.com';
  const email = 'admin@example.test';
  let sent;
  const gateway = createAdminGateway({
    keyFile: file, publicOrigin, email,
    send(options, callback) {
      sent = options;
      const outgoing = new PassThrough();
      outgoing.resume();
      outgoing.once('finish', () => callback(Object.assign(Readable.from(['response']), {
        statusCode: 303,
        headers: { 'set-cookie': ['old=value'], location: 'https://vps.nutsnews.com/admin/feeds' },
      })));
      return outgoing;
    },
  });
  function call(path, method, headers) {
    const source = Object.assign(Readable.from([]), { method, headers });
    const destination = new PassThrough();
    destination.resume();
    destination.writeHead = (status, headers) => Object.assign(destination, { status, headers });
    const forwarded = gateway(source, destination, new URL(path, publicOrigin));
    return { forwarded, destination };
  }

  try {
    assert.equal(call('/api/auth/session', 'GET', {}).forwarded, false);
    const crossSite = call('/admin/feeds', 'POST', { origin: 'https://www.nutsnews.com' });
    assert.equal(crossSite.destination.status, 403);
    assert.equal(sent, undefined);

    const { destination } = call('/admin/feeds?status=active', 'POST', {
      origin: publicOrigin,
      cookie: '__Host-nutsnews-observability=browser-secret',
      authorization: 'spoofed',
      'x-forwarded-host': 'www.nutsnews.com',
      'next-action': 'action-id',
    });
    await once(destination, 'end');
    assert.equal(sent.hostname, '127.0.0.1');
    assert.equal(sent.servername, 'vps.nutsnews.com');
    assert.equal(sent.path, '/admin/feeds?status=active');
    assert.equal(sent.headers['next-action'], 'action-id');
    assert.equal(sent.headers.cookie, undefined);
    assert.equal(sent.headers['x-forwarded-host'], undefined);
    const [, value] = sent.headers.authorization.split(' ');
    const [encoded, signature] = value.split('.');
    const claims = JSON.parse(Buffer.from(encoded, 'base64url'));
    assert.equal(claims.email, email);
    assert.equal(claims.aud, publicOrigin);
    assert.equal(claims.method, 'POST');
    assert.equal(claims.pathname, '/admin/feeds');
    assert.ok(claims.exp > Date.now());
    assert.ok(verify('sha256', Buffer.from(encoded), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url')));
    assert.equal(destination.status, 303);
    assert.equal(destination.headers.location, publicOrigin + '/admin/feeds');
    assert.equal(destination.headers['set-cookie'], undefined);
    assert.match(destination.headers['cache-control'], /no-store/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
