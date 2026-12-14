import { setTimeout as wait } from 'node:timers/promises';
import { check, collect, loadAiOperationTotals, loadPublishingHistory } from './checks.mjs';
import { easternDate, renderDailyReport } from './report.mjs';
import { dailyReportDate, loadState, saveState, updateState } from './state.mjs';
import { cloudflareMailer } from './mail.mjs';

const stateDir = process.env.STATE_DIRECTORY || process.env.OBSERVABILITY_STATE_DIR || './state';
const interval = 30_000;
const aiUsageInterval = 5 * 60_000;
const dryRun = process.argv.includes('--dry-run');
const sendPreview = process.argv.includes('--send-preview');
const send = dryRun ? null : cloudflareMailer({ url: process.env.MAIL_GATEWAY_URL, token: process.env.MAIL_GATEWAY_TOKEN });
const mailProvider = 'Cloudflare Email Service';

function emailCheck(email, pending) {
  if (!email) return check('email', 'unknown', 'No email delivery recorded yet', { pending });
  const success = email.ok;
  return check('email', success ? 'ok' : 'critical', success ? `${email.provider ?? 'Mail provider'} accepted the last notification` : email.detail, {
    lastAttempt: email.at, pending, lastKind: email.kind,
  });
}

async function deliver(state) {
  let processed = 0;
  for (const message of state.outbox) {
    if (processed >= 4) break;
    if (state.email?.provider === mailProvider && state.email.ok === false && Date.now() - Date.parse(state.email.at) < 120_000) break;
    const at = new Date().toISOString();
    try {
      const messageId = await send(message);
      state.email = { ok: true, at, kind: message.kind, provider: mailProvider };
      console.log(`Email accepted | ${message.kind} | ${messageId}`);
      processed += 1;
    } catch (error) {
      const detail = /^(Cloudflare email gateway returned HTTP \d{3}|Cloudflare Email Service returned no delivery ID)$/.test(error.message)
        ? error.message : 'Cloudflare email request failed';
      state.email = { ok: false, at, failureSince: state.email?.failureSince || at, kind: message.kind, detail, provider: mailProvider };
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
  const needsAiUsage = now - (state.aiUsage?.checkedAt ?? 0) >= aiUsageInterval;
  const [checks, history, aiTotals] = await Promise.all([
    collect(now, stateDir, state.checks),
    needsHistory ? loadPublishingHistory(now) : null,
    needsAiUsage ? loadAiOperationTotals(now) : null,
  ]);
  if (needsAiUsage) state.aiUsage = { checkedAt: now, totals: aiTotals };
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
  if (!process.env.NUTSNEWS_BACKEND_API_TOKEN) throw new Error('Missing NUTSNEWS_BACKEND_API_TOKEN');
}

do {
  const start = Date.now();
  await tick();
  if (dryRun || sendPreview) break;
  await wait(Math.max(1000, interval - (Date.now() - start)));
} while (true);
