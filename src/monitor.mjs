import { setTimeout as wait } from 'node:timers/promises';
import { check, collect, loadPublishingHistory } from './checks.mjs';
import { easternDate, renderDailyReport } from './report.mjs';
import { dailyReportDate, loadState, saveState, updateState } from './state.mjs';

const stateDir = process.env.STATE_DIRECTORY || process.env.OBSERVABILITY_STATE_DIR || './state';
const interval = 30_000;
const dryRun = process.argv.includes('--dry-run');
const sendPreview = process.argv.includes('--send-preview');

function emailCheck(email, pending) {
  if (!email) return check('email', 'unknown', 'No email delivery recorded yet', { pending });
  const success = email.ok;
  return check('email', success ? 'ok' : 'critical', success ? 'Mail provider accepted the last notification' : email.detail, {
    lastAttempt: email.at, pending, lastKind: email.kind,
  });
}

async function send(message) {
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    redirect: 'error',
    headers: {
      Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': `nutsnews-observability/${message.id}`,
    },
    body: JSON.stringify({
      from: process.env.REPORT_FROM,
      to: [process.env.REPORT_TO],
      subject: message.subject,
      text: message.text,
      html: message.html,
      tags: [{ name: 'nutsnews_observability', value: message.kind }],
    }),
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error(`Mail provider returned HTTP ${response.status}`);
  const payload = await response.json();
  if (typeof payload.id !== 'string') throw new Error('Mail provider response had no delivery ID');
  return payload.id;
}

async function deliver(state) {
  let processed = 0;
  for (const message of state.outbox) {
    if (processed >= 4) break;
    if (state.email?.ok === false && Date.now() - Date.parse(state.email.at) < 120_000) break;
    const at = new Date().toISOString();
    try {
      const messageId = await send(message);
      state.email = { ok: true, at, kind: message.kind };
      console.log(`Email accepted | ${message.kind} | ${messageId}`);
      processed += 1;
    } catch (error) {
      const detail = /^(Mail provider returned HTTP \d{3}|Mail provider response had no delivery ID)$/.test(error.message)
        ? error.message : 'Mail provider request failed';
      state.email = { ok: false, at, failureSince: state.email?.failureSince || at, kind: message.kind, detail };
      console.error(`Email delivery failed | ${message.kind} | ${detail}`);
      break;
    }
  }
  state.outbox.splice(0, processed);
  await saveState(stateDir, state);
}

async function tick() {
  const now = Date.now();
  const state = await loadState(stateDir);
  const needsHistory = dryRun || sendPreview || dailyReportDate(state, now);
  const [checks, history] = await Promise.all([
    collect(now, stateDir, state.checks),
    needsHistory ? loadPublishingHistory(now) : null,
  ]);
  checks.push(emailCheck(state.email, state.outbox.length));
  updateState(state, checks, now, 8, history);
  if (dryRun) {
    console.log(renderDailyReport(state, history).text);
    return;
  }
  if (sendPreview) {
    const messageId = await send({
      id: `preview/${state.generatedAt}`, kind: 'daily_preview',
      subject: `[NutsNews] Daily status · ${easternDate(now)} · updated layout`,
      ...renderDailyReport(state, history),
    });
    console.log(`Email accepted | daily_preview | ${messageId}`);
    return;
  }
  await saveState(stateDir, state);
  if (state.outbox.length) await deliver(state);
}

if (!dryRun) {
  for (const name of ['NUTSNEWS_BACKEND_API_TOKEN', 'RESEND_API_KEY', 'REPORT_FROM', 'REPORT_TO']) {
    if (!process.env[name]) throw new Error(`Missing ${name}`);
  }
}

do {
  const start = Date.now();
  await tick();
  if (dryRun || sendPreview) break;
  await wait(Math.max(1000, interval - (Date.now() - start)));
} while (true);
