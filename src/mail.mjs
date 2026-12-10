export function cloudflareMailer({ url, token }) {
  if (!token) throw new Error('Missing MAIL_GATEWAY_TOKEN');
  if (!url) throw new Error('Missing MAIL_GATEWAY_URL');
  const endpoint = new URL('/send', url);
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password) {
    throw new Error('MAIL_GATEWAY_URL must use HTTPS');
  }

  return async function send({ id, subject, text, html }) {
    const response = await fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, subject, text, html }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`Cloudflare email gateway returned HTTP ${response.status}`);
    const { messageId } = await response.json();
    if (typeof messageId !== 'string' || !messageId) throw new Error('Cloudflare Email Service returned no delivery ID');
    return messageId;
  };
}
