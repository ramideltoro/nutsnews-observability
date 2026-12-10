import { DurableObject } from 'cloudflare:workers';

const encoder = new TextEncoder();
const bodyLimit = 192 * 1024;
const retentionMs = 24 * 60 * 60_000;

function authorized(request, token) {
  const supplied = request.headers.get('Authorization');
  if (!supplied || !token) return false;
  const expected = encoder.encode(`Bearer ${token}`);
  const actual = encoder.encode(supplied);
  return expected.length === actual.length && crypto.subtle.timingSafeEqual(expected, actual);
}

async function readMessage(request) {
  if (!request.body) return null;
  const stream = request.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let data = '';
  while (true) {
    const { done, value } = await stream.read();
    if (done) break;
    size += value.byteLength;
    if (size > bodyLimit) {
      await stream.cancel();
      return null;
    }
    data += decoder.decode(value, { stream: true });
  }
  const message = JSON.parse(data + decoder.decode());
  if (!message || !/^(?:daily|incident|preview)\/[\dT:.Z-]{10,30}$/.test(message.id)
    || typeof message.subject !== 'string' || !message.subject || message.subject.length > 220 || /[\r\n]/.test(message.subject)
    || typeof message.text !== 'string' || !message.text || !(message.html === undefined || typeof message.html === 'string')) return null;
  return { id: message.id, subject: message.subject, text: message.text, html: message.html };
}

export default {
  async fetch(request, env) {
    const response = (body, status) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
    if (new URL(request.url).pathname !== '/send') return response({ error: 'Not found' }, 404);
    if (request.method !== 'POST') return response({ error: 'Method not allowed' }, 405);
    if (!authorized(request, env.MAIL_GATEWAY_TOKEN)) return response({ error: 'Unauthorized' }, 401);
    const message = await readMessage(request).catch(() => null);
    if (!message) return response({ error: 'Invalid message' }, 400);

    try {
      const messageId = await env.MAIL_DELIVERY.getByName(message.id).send(message);
      return response({ messageId }, 200);
    } catch (error) {
      const code = /^E_[A-Z_]+$/.test(error?.code) ? error.code
        : error?.message?.match(/\bE_[A-Z_]+\b/)?.[0] ?? 'EMAIL_SEND_FAILED';
      console.error(`Cloudflare email submission failed | ${code}`);
      return response({ error: code }, 502);
    }
  },
};

export class MailDelivery extends DurableObject {
  pending = null;

  send(message) {
    if (!this.pending) {
      this.pending = this.sendOnce(message).finally(() => { this.pending = null; });
    }
    return this.pending;
  }

  async sendOnce({ subject, text, html }) {
    const saved = await this.ctx.storage.get('receipt');
    if (saved) return saved;
    await this.ctx.storage.setAlarm(Date.now() + retentionMs);
    const { messageId } = await this.env.OUTBOUND_EMAIL.send({
      from: { email: this.env.MAIL_FROM_ADDRESS, name: 'NutsNews Observability' },
      to: this.env.MAIL_TO_ADDRESS,
      subject,
      text,
      ...(html ? { html } : {}),
    });
    if (!messageId) throw new Error('Missing Cloudflare Email Service receipt');
    await this.ctx.storage.put('receipt', messageId);
    return messageId;
  }

  async alarm() {
    await this.ctx.storage.deleteAll();
  }
}
