import { createHash, createHmac, createPublicKey, randomBytes, timingSafeEqual, verify } from 'node:crypto';

const issuers = new Set(['https://accounts.google.com', 'accounts.google.com']);
const oauthCookie = '__Host-nutsnews-oauth';
export const sessionCookie = '__Host-nutsnews-observability';
const cookieOptions = '; Path=/; Secure; HttpOnly; SameSite=Lax';
export const callbackPath = '/api/auth/callback/google';

function localReturnPath(value, publicOrigin) {
  if (!value?.startsWith('/admin') || value.startsWith('//')) return '/';
  const target = new URL(value, publicOrigin);
  return target.origin === publicOrigin &&
    (target.pathname === '/admin' || target.pathname.startsWith('/admin/'))
    ? target.pathname + target.search
    : '/';
}

export const cookie = (name, token, seconds) => `${name}=${token}; Max-Age=${seconds}${cookieOptions}`;
const random = () => randomBytes(32).toString('base64url');
const decode = value => JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
const safeEqual = (a, b) => typeof a === 'string' && typeof b === 'string'
  && Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const matchesAudience = (audience, client) => Array.isArray(audience) ? audience.includes(client) : audience === client;

function readCookie(headers, name) {
  return (headers.cookie ?? '').split(';').map(part => part.trim()).find(part => part.startsWith(name + '='))?.slice(name.length + 1);
}

export function verifyClaims(claims, { clientId, email, nonce, now = Date.now() }) {
  const seconds = Math.floor(now / 1000);
  return issuers.has(claims.iss)
    && matchesAudience(claims.aud, clientId)
    && (!claims.azp || claims.azp === clientId)
    && typeof claims.exp === 'number' && claims.exp > seconds
    && typeof claims.iat === 'number' && claims.iat <= seconds + 60
    && typeof claims.sub === 'string' && claims.sub.length > 0
    && claims.email_verified === true && typeof claims.email === 'string'
    && claims.email.toLowerCase() === email
    && safeEqual(claims.nonce, nonce);
}

export function authenticator({ clientId, clientSecret, signingKey, publicOrigin, email }) {
  const authEmail = email.toLowerCase();
  const redirectUri = publicOrigin + callbackPath;
  let keys = { expires: 0, rows: [] };
  let lastKeyFetch = 0;

  function sign(payload) {
    const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return `${encoded}.${createHmac('sha256', signingKey).update(encoded).digest('base64url')}`;
  }

  function unwrap(token, kind) {
    try {
      const [encoded, mac, extra] = token.split('.');
      if (extra || !safeEqual(mac, createHmac('sha256', signingKey).update(encoded).digest('base64url'))) return null;
      const claims = decode(encoded);
      return claims.kind === kind && claims.exp > Date.now() ? claims : null;
    } catch {
      return null;
    }
  }

  async function signingPublicKey(kid) {
    const now = Date.now();
    let key = keys.rows.find(row => row.kid === kid);
    if (now - lastKeyFetch > 10_000 && (now >= keys.expires || !key)) {
      lastKeyFetch = now;
      const response = await fetch('https://www.googleapis.com/oauth2/v3/certs', {
        redirect: 'error', signal: AbortSignal.timeout(6000),
      });
      if (!response.ok) throw new Error('Google signing keys are unavailable');
      const ttl = Number(/max-age=(\d+)/i.exec(response.headers.get('cache-control') ?? '')?.[1] ?? 300);
      const result = await response.json();
      keys = { expires: now + Math.min(ttl, 24 * 3600) * 1000, rows: result.keys };
      key = keys.rows.find(row => row.kid === kid);
    }
    if (!key || keys.expires <= now || key.kty !== 'RSA') throw new Error('Unrecognized Google signing key');
    return createPublicKey({ key, format: 'jwk' });
  }

  async function verifyGoogleToken(token, nonce) {
    const [header, payload, signature, extra] = token.split('.');
    if (extra || !header || !payload || !signature) return false;
    const parsedHeader = decode(header);
    if (parsedHeader.alg !== 'RS256' || typeof parsedHeader.kid !== 'string') return false;
    const key = await signingPublicKey(parsedHeader.kid);
    return verify('RSA-SHA256', Buffer.from(`${header}.${payload}`), key, Buffer.from(signature, 'base64url'))
      && verifyClaims(decode(payload), { clientId, email: authEmail, nonce });
  }

  function login(returnTo) {
    const state = random();
    const nonce = random();
    const verifier = random();
    const destination = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    destination.search = new URLSearchParams({
      client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: 'openid email',
      state, nonce, code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      prompt: 'select_account',
    });
    return { location: destination.toString(), cookie: cookie(oauthCookie, sign({ kind: 'oauth', state, nonce, verifier, returnTo: localReturnPath(returnTo, publicOrigin), exp: Date.now() + 600_000 }), 600) };
  }

  async function callback(headers, url) {
    const clear = cookie(oauthCookie, '', 0);
    const pending = unwrap(readCookie(headers, oauthCookie), 'oauth');
    const code = url.searchParams.get('code');
    if (!pending || !safeEqual(pending.state, url.searchParams.get('state')) || !code || url.searchParams.has('error')) {
      return { status: 403, clear };
    }
    const response = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(7000),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri, grant_type: 'authorization_code', code_verifier: pending.verifier, code }),
    });
    if (!response.ok) return { status: 403, clear };
    const data = await response.json();
    if (typeof data.id_token !== 'string' || !await verifyGoogleToken(data.id_token, pending.nonce)) return { status: 403, clear };
    const duration = 12 * 3600;
    return {
      status: 303, clear, returnTo: localReturnPath(pending.returnTo, publicOrigin),
      session: cookie(sessionCookie, sign({ kind: 'session', email: authEmail, exp: Date.now() + duration * 1000 }), duration),
    };
  }

  return {
    login, callback,
    signedIn: headers => unwrap(readCookie(headers, sessionCookie), 'session')?.email === authEmail,
  };
}
