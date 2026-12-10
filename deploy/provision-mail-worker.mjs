import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const workerName = 'nutsnews-observability-mail';

export async function provisionMailWorker({ accountId, apiToken, gatewayToken, sender, recipient }) {
  if (!accountId || !apiToken || !gatewayToken || !sender || !recipient) throw new Error('Missing mail Worker configuration');
  if (!/^[0-9a-f]{32}$/.test(accountId) || !/^[A-Za-z0-9_-]{43,}$/.test(gatewayToken)
    || !/^[^\s@]+@nutsnews\.com$/i.test(sender) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)) {
    throw new Error('Invalid mail Worker configuration');
  }

  const account = `https://api.cloudflare.com/client/v4/accounts/${accountId}`;
  const script = `/workers/scripts/${workerName}`;
  async function api(path, { method = 'GET', body, allowMissing = false } = {}) {
    const headers = { Authorization: `Bearer ${apiToken}` };
    if (typeof body === 'string') headers['Content-Type'] = 'application/json';
    const response = await fetch(`${account}${path}`, {
      method, headers, body, redirect: 'error', signal: AbortSignal.timeout(20_000),
    });
    const payload = await response.json();
    if (allowMissing && response.status === 404) return null;
    if (!response.ok || !payload.success) {
      throw new Error(`${method} ${path} failed with HTTP ${response.status} (${payload.errors?.map(error => error.code).join(', ') || 'no code'})`);
    }
    return payload.result;
  }

  const { subdomain } = await api('/workers/subdomain');
  if (!/^[a-z0-9-]+$/.test(subdomain)) throw new Error('Workers subdomain is unavailable');
  const existing = await api(script + '/settings', { allowMissing: true });
  const migration = existing ? {} : { migrations: { new_tag: 'v1', steps: [{ new_sqlite_classes: ['MailDelivery'] }] } };
  const metadata = {
    main_module: 'worker.mjs',
    compatibility_date: '2026-12-07',
    ...migration,
    bindings: [
      { type: 'send_email', name: 'OUTBOUND_EMAIL', destination_address: recipient, allowed_sender_addresses: [sender] },
      { type: 'durable_object_namespace', name: 'MAIL_DELIVERY', class_name: 'MailDelivery' },
      { type: 'plain_text', name: 'MAIL_FROM_ADDRESS', text: sender },
      { type: 'plain_text', name: 'MAIL_TO_ADDRESS', text: recipient },
      { type: 'secret_text', name: 'MAIL_GATEWAY_TOKEN', text: gatewayToken },
    ],
    observability: { enabled: true, logs: { enabled: true, invocation_logs: true } },
  };
  const form = new FormData();
  form.set('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
  form.set('worker.mjs', new Blob([await readFile(new URL('../mail-worker/worker.mjs', import.meta.url))], { type: 'application/javascript+module' }), 'worker.mjs');
  await api(script, { method: 'PUT', body: form });
  await api(`${script}/subdomain`, { method: 'POST', body: JSON.stringify({ enabled: true, previews_enabled: false }) });
  return `https://${workerName}.${subdomain}.workers.dev`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  const url = await provisionMailWorker({
    accountId: env.CLOUDFLARE_ACCOUNT_ID,
    apiToken: env.CLOUDFLARE_API_TOKEN,
    gatewayToken: env.MAIL_GATEWAY_TOKEN,
    sender: env.MAIL_FROM_ADDRESS,
    recipient: env.MAIL_TO_ADDRESS,
  });
  console.log(url);
}
