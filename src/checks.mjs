import { statfs, readFile } from 'node:fs/promises';
import { availableParallelism, loadavg, totalmem, freemem } from 'node:os';
import { performance } from 'node:perf_hooks';
import { easternDate, publishingDays } from './report.mjs';

const minutes = 60_000;
const hours = 60 * minutes;
const providerMode = 'backend_postgres_primary';
const publicSite = process.env.NUTSNEWS_PUBLIC_URL || 'https://www.nutsnews.com';
const backend = process.env.NUTSNEWS_BACKEND_API_URL || 'https://backend.nutsnews.com';
const localAI = 'https://ai.nutsnews.com/health';
const edge = 'https://nutsnews-worker-0.nutsnews.workers.dev/public-feed-snapshot';
const edgeLanguages = ['fr', 'ja', 'de-CH', 'de', 'el'];
const primaryOrigin = 'https://vps.nutsnews.com/readyz';
const secondary = 'https://nutsnews.vercel.app/readyz';
const netlify = 'https://nutsnews-standby.netlify.app/readyz';
const dnsFailover = 'https://nutsnews-dns-failover.nutsnews.workers.dev/healthz';
const feedDeliveryThresholds = { warning: 5 * minutes, critical: 15 * minutes };
const edgeDeliveryThresholds = { warning: 3 * hours, critical: 6 * hours };

const checks = {
  website: ['Public website', 'Reader experience'],
  articleApi: ['Public article API', 'Reader experience'],
  publishing: ['Article publishing', 'Reader experience'],
  databaseFeed: ['Database feed snapshot', 'Reader experience'],
  readerFeed: ['Public feed delivery', 'Reader experience'],
  edge: ['Edge feed snapshot', 'Reader experience'],
  localizedEdge: ['Translated edge feeds', 'Reader experience'],
  primaryOrigin: ['VPS origin readiness', 'Reader experience'],
  failoverOrigin: ['Vercel failover origin', 'Reader experience'],
  netlifyOrigin: ['Netlify production standby', 'Reader experience'],
  dnsFailover: ['DNS failover controller', 'Reader experience'],
  database: ['Production database', 'Ingestion and storage'],
  ingestion: ['RSS scheduler', 'Ingestion and storage'],
  sources: ['RSS sources', 'Ingestion and storage'],
  backups: ['Backend backups and restore', 'Ingestion and storage'],
  localAI: ['Local AI server (primary)', 'AI curation'],
  fallback: ['OpenAI fallback', 'AI curation'],
  host: ['Observability VPS', 'Monitoring'],
  kernelMemory: ['VPS out-of-memory events', 'Monitoring'],
  email: ['Email delivery', 'Monitoring'],
};

export function check(id, level, detail, metrics = {}) {
  const [label, group] = checks[id];
  return { id, label, group, level, detail, metrics };
}

class HttpError extends Error {
  constructor(status) {
    super(`HTTP ${status}`);
    this.name = 'HttpError';
    this.status = status;
  }
}

async function request(url, options = {}) {
  const res = await fetch(url, {
    redirect: 'error',
    signal: AbortSignal.timeout(8500),
    ...options,
  });
  if (!res.ok) throw new HttpError(res.status);
  return res;
}

function safeError(error) {
  if (error instanceof HttpError) return error.message;
  if (error.name === 'TimeoutError') return 'Request timed out';
  if (error instanceof SyntaxError) return 'Unexpected response format';
  return 'Connection or response check failed';
}

async function timed(id, fn, severity = 'critical') {
  const start = performance.now();
  let result;
  try { result = await fn(); }
  catch (error) { result = check(id, severity, safeError(error)); }
  return { ...result, durationMs: Math.round(performance.now() - start) };
}

async function backendRead(operation, body, signal = AbortSignal.timeout(8500)) {
  const res = await request(`${backend}/api/app/db/${operation}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.NUTSNEWS_BACKEND_API_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ providerMode, ...body }),
    signal,
  });
  return res.json();
}

export async function loadAiOperationTotals(now, read = backendRead) {
  const since = new Date(now - 24 * hours).toISOString();
  const limit = 5000;
  const totals = { local: 0, openai: 0 };
  try {
    const response = await read('load-admin-ai-usage', { since, limit });
    const rows = requireRows(response.rows?.[0]?.usageRunRows);
    if (rows.length >= limit) return null;

    for (const row of rows) {
      const started = Date.parse(row.run_started_at);
      if (!Number.isFinite(started)) return null;
      if (started > now) continue;

      const { local_ai_call_count: local, openai_call_count: openai } = row;
      if (![local, openai].every(count => Number.isSafeInteger(count) && count >= 0)) return null;
      totals.local += local;
      totals.openai += openai;
    }
    return totals;
  } catch {
    return null;
  }
}

export async function loadPublishingHistory(now, read = backendRead) {
  const dayKeys = publishingDays(now);
  const counts = new Map(dayKeys.map(day => [day, 0]));
  const seen = new Set();
  const limit = 1000;
  const signal = AbortSignal.timeout(6000);
  const result = () => ({ days: dayKeys.map(date => ({ date, count: counts.get(date) })) });

  try {
    for (let offset = 0; offset < 10_000; offset += limit) {
      const rows = requireRows(await read('load-article-sitemap-items-page', { limit, offset }, signal));
      for (const row of rows) {
        if (!row.published_on_site_at) return result();
        const timestamp = Date.parse(row.published_on_site_at);
        const date = easternDate(timestamp);
        if (date < dayKeys[0]) return result();
        if (timestamp <= now && counts.has(date) && !seen.has(row.id)) {
          seen.add(row.id);
          counts.set(date, counts.get(date) + 1);
        }
      }
      if (rows.length < limit) return result();
    }
  } catch {
    // Failed or incomplete history must not be shown as days with zero stories.
  }
  return null;
}

function requireRows(rows) {
  if (!Array.isArray(rows)) throw new SyntaxError('Expected array');
  return rows;
}

function latestIso(values) {
  const latest = Math.max(...values.map(Date.parse).filter(Number.isFinite));
  return Number.isFinite(latest) ? new Date(latest).toISOString() : null;
}

function ageLabel(ms) {
  const mins = Math.round(Math.max(0, ms) / minutes);
  return mins < 60 ? `${mins} min` : `${Math.floor(mins / 60)} hr ${mins % 60} min`;
}

export function freshness(id, latest, now, warnMs, criticalMs, label) {
  const age = now - Date.parse(latest);
  const metrics = { latest, ageMinutes: Number.isFinite(age) ? Math.round(age / minutes) : null };
  if (!Number.isFinite(age) || age < -5 * minutes) return check(id, 'critical', `${label} timestamp is missing or invalid`, metrics);
  const level = age >= criticalMs ? 'critical' : age >= warnMs ? 'warning' : 'ok';
  return check(id, level, `${label} ${ageLabel(age)} ago`, metrics);
}

export function evaluateFallback(reviews, now) {
  const observations = reviews.filter(row => row.ai_provider === 'openai' && Number.isFinite(Date.parse(row.reviewed_at)));
  const providerError = row => /^OpenAI request (?:failed|exception)|^OPENAI_API_KEY|^AI review exception/i.test(row.reason ?? '');
  const failures = observations.filter(providerError);
  const latestFailure = latestIso(failures.map(row => row.reviewed_at));
  const latestSuccess = latestIso(observations.filter(row => !providerError(row)).map(row => row.reviewed_at));
  const newFailure = latestFailure && (!latestSuccess || Date.parse(latestFailure) >= Date.parse(latestSuccess));
  const metrics = { latestSuccess, latestFailure, failures24h: failures.filter(row => now - Date.parse(row.reviewed_at) <= 24 * hours).length };
  if (newFailure) {
    const failed = failures.find(row => Date.parse(row.reviewed_at) === Date.parse(latestFailure));
    const code = /^OpenAI request failed: (\d{3})/.exec(failed?.reason ?? '')?.[1];
    const reason = code === '429'
      ? 'OpenAI rejected the latest review with HTTP 429. Check API credits and limits'
      : code ? `OpenAI rejected the latest review with HTTP ${code}` : 'OpenAI could not complete the latest review';
    return check('fallback', 'critical', reason, metrics);
  }
  if (!latestSuccess || now - Date.parse(latestSuccess) > 24 * hours) {
    return check('fallback', 'unknown', 'No successful fallback review observed in the past 24 hours', metrics);
  }
  return check('fallback', 'ok', `Latest successful fallback review ${ageLabel(now - Date.parse(latestSuccess))} ago`, metrics);
}

export function evaluateIngestion(runs, now) {
  const scheduled = runs.filter(row => row.run_source === 'scheduled');
  const latest = scheduled[0];
  const metrics = {
    scheduledRuns: scheduled.length,
    shardsSeen: new Set(scheduled.map(row => row.shard_index)).size,
    acceptedInSample: scheduled.reduce((sum, row) => sum + (row.accepted_count ?? 0), 0),
    fetchedInSample: scheduled.reduce((sum, row) => sum + (row.fetched_count ?? 0), 0),
  };
  const freshnessResult = freshness('ingestion', latest?.run_started_at ?? null, now, 12 * minutes, 20 * minutes, 'Last scheduled run');
  if (freshnessResult.level !== 'ok') return { ...freshnessResult, metrics: { ...freshnessResult.metrics, ...metrics } };
  if (latest.success !== true) return check('ingestion', 'critical', `Latest scheduled run failed on shard ${latest.shard_index}`, metrics);
  return check('ingestion', 'ok', `${freshnessResult.detail} · ${metrics.shardsSeen} shards observed`, { ...freshnessResult.metrics, ...metrics });
}

async function websiteCheck() {
  const response = await request(publicSite);
  const html = await response.text();
  if (!/NutsNews/i.test(html) || !response.headers.get('content-type')?.includes('text/html')) throw new SyntaxError('Unexpected page');
  return check('website', 'ok', `HTTP ${response.status} · expected homepage content present`);
}

async function articleApiCheck() {
  const response = await request(`${publicSite}/api/articles?page=0`);
  const articles = requireRows((await response.json()).articles);
  if (!articles.length || typeof articles[0].title !== 'string') throw new SyntaxError('Unexpected feed');
  const latest = latestIso(articles.map(row => row.published_on_site_at));
  return check('articleApi', 'ok', `HTTP ${response.status} · ${articles.length} articles returned`, {
    count: articles.length, latest, cache: response.headers.get('cf-cache-status'),
    titles: articles.slice(0, 3).map(row => row.title),
  });
}

export function compareFeedDelivery(id, source, observed, now, description, previous) {
  const expected = Date.parse(source);
  const actual = Date.parse(observed);
  const metrics = { expectedLatest: source, observedLatest: observed };
  if (!Number.isFinite(expected) || !Number.isFinite(actual)) {
    return check(id, 'unknown', 'Freshness comparison is unavailable', metrics);
  }
  if (actual >= expected) return check(id, 'ok', description.current, metrics);
  const lastMissing = Date.parse(previous?.metrics?.firstMissing);
  const firstMissing = lastMissing > actual ? Math.min(lastMissing, expected) : expected;
  metrics.firstMissing = new Date(firstMissing).toISOString();
  const age = now - firstMissing;
  const { warning, critical } = id === 'edge' || id === 'localizedEdge'
    ? edgeDeliveryThresholds : feedDeliveryThresholds;
  const level = age >= critical ? 'critical' : age >= warning ? 'warning' : 'ok';
  return check(id, level, `${description.pending} · at least ${ageLabel(age)} behind`, metrics);
}

export function confirmCheckChange(row, previous, requiredSamples = 3) {
  if (!previous || row.level === previous.level || row.level === 'unknown' || previous.level === 'unknown') return row;
  const count = previous.pending?.level === row.level ? previous.pending.count + 1 : 1;
  if (count >= requiredSamples) return row;
  return {
    ...row,
    level: previous.level,
    detail: `${row.level === 'ok' ? 'Confirming recovery' : 'Confirming severity change'} (${count}/${requiredSamples}) · ${row.detail}`,
    pending: { level: row.level, count },
  };
}

async function databaseChecks(now) {
  let runs;
  try { runs = requireRows(await backendRead('load-admin-worker-runs', { limit: 36 })); }
  catch (error) {
    return [
      check('database', 'critical', safeError(error)),
      check('ingestion', 'unknown', 'Scheduler evidence is unavailable from the database'),
    ];
  }
  return [
    check('database', 'ok', 'Production PostgreSQL returned worker records through its API'),
    evaluateIngestion(runs, now),
  ];
}

async function publishingCheck(now) {
  const response = await backendRead('load-admin-production-readiness', {});
  const data = response.rows?.[0];
  const recent = requireRows(data?.recentArticles);
  const latest = latestIso(recent.map(row => row.published_on_site_at));
  const result = freshness('publishing', latest, now, 6 * hours, 12 * hours, 'Last article published');
  return {
    ...result,
    metrics: { ...result.metrics, last24Hours: data.articlesLast24Hours, last7Days: data.articlesLast7Days },
  };
}

async function durableFeedTimestamps() {
  try {
    const [primary, snapshot] = await Promise.all([
      backendRead('load-published-articles', { limit: 1 }),
      backendRead('load-public-feed-snapshot', { limit: 1 }),
    ]);
    return { primary: requireRows(primary)[0]?.published_on_site_at, snapshot: requireRows(snapshot)[0]?.published_on_site_at };
  } catch {
    return {};
  }
}

async function loadEdgeSnapshot(language) {
  const query = new URLSearchParams({ lang: language, pageSize: '1' });
  const data = await (await request(`${edge}?${query}`)).json();
  if (data.languageCode !== language) throw new SyntaxError('Unexpected edge language');
  return data;
}

async function edgeCheck() {
  const data = await loadEdgeSnapshot('en');
  const first = requireRows(data.articles)[0];
  if (!first?.published_on_site_at) return check('edge', 'critical', 'Edge snapshot is unavailable or empty');
  return check('edge', 'ok', 'Edge snapshot returned a story', {
    latest: first.published_on_site_at, refreshedAt: data.refreshedAt, articleCount: data.articleCount,
  });
}

async function localizedEdgeCheck(durableLatest, now, previous) {
  const result = await Promise.all(edgeLanguages.map(async language => {
    try {
      const data = await loadEdgeSnapshot(language);
      const latest = requireRows(data.articles)[0]?.published_on_site_at;
      if (!latest) return { language, level: 'warning', detail: 'Snapshot has no articles' };
      const prior = previous?.metrics.feeds?.find(feed => feed.language === language);
      const row = compareFeedDelivery('localizedEdge', durableLatest, latest, now, {
        current: 'Snapshot is current', pending: 'Newest article has not reached the snapshot',
      }, { metrics: prior });
      return { language, level: row.level, detail: row.detail, ...row.metrics };
    } catch (error) {
      return { language, level: 'warning', detail: safeError(error) };
    }
  }));
  const levels = ['critical', 'warning', 'unknown', 'ok'];
  const level = levels.find(value => result.some(feed => feed.level === value));
  const affected = result.filter(feed => feed.level === level).map(feed => feed.language).join(', ');
  const lagging = result.filter(feed => feed.firstMissing).map(feed => feed.language).join(', ');
  const detail = level === 'ok' ? (lagging
    ? `Translated snapshots within the lag allowance · behind: ${lagging}`
    : 'All five translated snapshots match the saved feed')
    : level === 'unknown' ? 'Freshness comparison is unavailable' : `Check translated snapshots for ${affected}`;
  return check('localizedEdge', level, detail, { feeds: result });
}

async function primaryOriginCheck() {
  const data = await (await request(primaryOrigin)).json();
  if (data.ready !== true || data.deploymentTarget !== 'production-vps') {
    return check('primaryOrigin', 'critical', 'Primary origin returned an unexpected readiness response');
  }
  return check('primaryOrigin', 'ok', 'Primary VPS origin is ready');
}

async function dnsFailoverCheck() {
  const response = await request(dnsFailover);
  if ((await response.text()).trim() !== 'ok') throw new SyntaxError('Unexpected controller response');
  return check('dnsFailover', 'ok', 'DNS failover controller is reachable');
}

async function failoverOriginCheck() {
  const response = await fetch(secondary, { redirect: 'error', signal: AbortSignal.timeout(8500) });
  const errorCode = response.headers.get('x-vercel-error');
  if (!response.ok) {
    const detail = errorCode === 'DEPLOYMENT_DISABLED' ? 'Deployment disabled by Vercel' : 'Failover readiness request failed';
    return check('failoverOrigin', 'warning', `${detail} (HTTP ${response.status})`, { status: response.status, errorCode });
  }
  const data = await response.json();
  if (data.ready !== true && data.status !== 'ready' && data.ok !== true) {
    return check('failoverOrigin', 'warning', 'Failover returned an unexpected readiness response');
  }
  return check('failoverOrigin', 'ok', 'Vercel failover origin is ready');
}

export function evaluateNetlifyReadiness(data) {
  if (data?.ok !== true || data.ready !== true || data.deploymentTarget !== 'netlify-production') {
    return check('netlifyOrigin', 'warning', 'Netlify returned an unexpected production readiness response');
  }
  const sourceCommit = typeof data.sourceCommit === 'string' ? data.sourceCommit : null;
  const buildId = typeof data.buildId === 'string' ? data.buildId : null;
  const detail = sourceCommit ? `Netlify production standby is ready · commit ${sourceCommit.slice(0, 7)}` : 'Netlify production standby is ready';
  return check('netlifyOrigin', 'ok', detail, { sourceCommit, buildId });
}

async function netlifyOriginCheck() {
  return evaluateNetlifyReadiness(await (await request(netlify)).json());
}

async function sourcesCheck(now) {
  const data = (await backendRead('load-admin-rss-feed-health', { limit: 1000 })).rows?.[0];
  const active = requireRows(data?.rssFeedRows).filter(row => row.is_active);
  const health = new Map(requireRows(data?.feedHealthRows).map(row => [row.feed_url, row]));
  if (!active.length) return check('sources', 'critical', 'No active RSS sources are configured');
  const problems = [];
  let healthy = 0;
  for (const feed of active) {
    const row = health.get(feed.url);
    const recent = now - Date.parse(row?.last_checked_at) < 3 * hours;
    if (recent && row.last_status >= 200 && row.last_status < 400) healthy += 1;
    else problems.push({ source: feed.source, status: recent ? `HTTP ${row.last_status ?? 'unknown'}` : 'No recent check' });
  }
  const ratio = healthy / active.length;
  const level = ratio < 0.25 ? 'critical' : ratio < 0.85 ? 'warning' : 'ok';
  return check('sources', level, `${healthy} of ${active.length} active feeds succeeded on their latest check`, {
    active: active.length, healthy, problems: problems.slice(0, 15),
  });
}

function parseSamples(body) {
  if (body.status !== 'success' || !Array.isArray(body.data?.result)) throw new SyntaxError('Invalid metrics response');
  return body.data.result.map(row => Number(row.value?.[1])).filter(Number.isFinite);
}

async function backupCheck() {
  if (!process.env.PROMETHEUS_URL || !process.env.PROMETHEUS_TOKEN) {
    return check('backups', 'unknown', 'Backend backup metrics are not configured');
  }
  const url = new URL(process.env.PROMETHEUS_URL);
  url.pathname = url.pathname.replace(/\/$/, '') + '/api/v1/query';
  const get = async expression => {
    const query = new URL(url);
    query.searchParams.set('query', expression);
    const res = await request(query, {
      headers: { Authorization: 'Basic ' + Buffer.from(`${process.env.PROMETHEUS_USER}:${process.env.PROMETHEUS_TOKEN}`).toString('base64') },
    });
    return parseSamples(await res.json())[0];
  };
  const [age, verified, restore] = await Promise.all([
    get('max(nutsnews_backend_backup_last_success_age_seconds)'),
    get('min(nutsnews_backend_backup_stage_healthy{stage="verification"})'),
    get('min(nutsnews_backend_backup_stage_healthy{stage="restore_drill"})'),
  ]);
  if (!Number.isFinite(age) || age < 0 || verified === undefined || restore === undefined) {
    return check('backups', 'warning', 'Backend backup, verification, or restore-drill telemetry is missing', { age, verified, restore });
  }
  const level = age >= 36 * 3600 || !verified || !restore ? 'critical' : age >= 28 * 3600 ? 'warning' : 'ok';
  return check('backups', level, `Last successful backup ${ageLabel(age * 1000)} ago · verification ${verified ? 'passed' : 'failed'} · restore drill ${restore ? 'passed' : 'failed'}`, { age, verified, restore });
}

async function hostCheck(stateDir) {
  const stats = await statfs(stateDir);
  const disk = Math.round(100 * (1 - stats.bavail / stats.blocks));
  const available = await readFile('/proc/meminfo', 'utf8').then(text => /^MemAvailable:\s+(\d+)/m.exec(text)?.[1]).catch(() => null);
  const memory = Math.round(100 * (available ? Number(available) * 1024 : freemem()) / totalmem());
  const load = Math.round(100 * loadavg()[1] / availableParallelism());
  const level = disk >= 95 || memory <= 5 || load >= 220 ? 'critical'
    : disk >= 85 || memory <= 12 || load >= 150 ? 'warning' : 'ok';
  return check('host', level, `Disk ${disk}% used · memory ${memory}% available · 5-minute load ${load}% of CPU capacity`, { disk, memory, load });
}

export function evaluateKernelMemory(evidence, now) {
  const collected = Date.parse(evidence?._collector_cache?.collected_at);
  if (evidence?.available !== true || !Array.isArray(evidence.recent_lines) || !(now - collected < 20 * minutes)) {
    return check('kernelMemory', 'warning', 'Kernel memory evidence is unavailable or stale');
  }
  const year = new Date(now).getUTCFullYear();
  const kills = evidence.recent_lines.flatMap(line => {
    const event = /^(\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2})\s.*\b[Kk]illed process \d+\b/.exec(line);
    if (!event) return [];
    const currentYear = Date.parse(`${event[1]} ${year} UTC`);
    const at = currentYear > now ? Date.parse(`${event[1]} ${year - 1} UTC`) : currentYear;
    return Number.isFinite(at) ? [at] : [];
  });
  const recent = kills.filter(at => now - at < 24 * hours).length;
  const lastKill = kills.length ? new Date(Math.max(...kills)).toISOString() : null;
  const metrics = { kills24h: recent, lastKill };
  if (recent) return check('kernelMemory', recent > 1 ? 'critical' : 'warning', `${recent} process ${recent > 1 ? 'kills' : 'kill'} from memory exhaustion in the past 24 hours`, metrics);
  return check('kernelMemory', 'ok', lastKill ? `No kills in 24 hours · last ${ageLabel(now - Date.parse(lastKill))} ago` : 'No out-of-memory kills in the past seven days', metrics);
}

async function kernelMemoryCheck(now) {
  const path = '/opt/nutsnews/portal-assets/data/status.json';
  const status = JSON.parse(await readFile(path, 'utf8'));
  return evaluateKernelMemory(status.resources?.oom_evidence, now);
}

export async function collect(now, stateDir, previous) {
  const cached = id => previous.find(item => item.id === id);
  const slow = (id, fn) => {
    const last = cached(id);
    return last && now - Date.parse(last.checkedAt) < 5 * minutes
      ? last : timed(id, fn, 'warning').then(row => ({ ...row, checkedAt: new Date(now).toISOString() }));
  };
  const durableRead = durableFeedTimestamps();
  const [website, articleApi, database, publishing, durable, edgeProbe, localized, origin, failover, netlifyStandby, dns, primary, fallback, sources, backups, host, kernelMemory] = await Promise.all([
    timed('website', websiteCheck),
    timed('articleApi', articleApiCheck),
    databaseChecks(now),
    timed('publishing', () => publishingCheck(now), 'unknown'),
    durableRead,
    timed('edge', edgeCheck),
    slow('localizedEdge', async () => localizedEdgeCheck((await durableRead).snapshot, now, cached('localizedEdge'))),
    timed('primaryOrigin', primaryOriginCheck),
    slow('failoverOrigin', failoverOriginCheck),
    slow('netlifyOrigin', netlifyOriginCheck),
    slow('dnsFailover', dnsFailoverCheck),
    timed('localAI', async () => {
      const data = await (await request(localAI)).json();
      if (data.ok !== true || data.defaultModel !== 'qwen2.5:3b' || !data.availableModels?.includes('qwen2.5:3b')) {
        return check('localAI', 'warning', 'Server responded but qwen2.5:3b is unavailable');
      }
      return check('localAI', 'ok', 'Server is reachable with qwen2.5:3b installed');
    }, 'warning'),
    timed('fallback', async () => evaluateFallback(requireRows(await backendRead('load-admin-article-review-rows', { limit: 150 })), now), 'unknown'),
    slow('sources', () => sourcesCheck(now)),
    slow('backups', backupCheck),
    timed('host', () => hostCheck(stateDir)),
    slow('kernelMemory', () => kernelMemoryCheck(now)),
  ]);
  const databaseFeed = compareFeedDelivery('databaseFeed', durable.primary, durable.snapshot, now, {
    current: 'Snapshot matches the latest published article', pending: 'A published article is missing from the database feed snapshot',
  }, cached('databaseFeed'));
  const readerFeed = compareFeedDelivery('readerFeed', durable.snapshot, articleApi.metrics.latest, now, {
    current: 'Public API matches the database feed snapshot', pending: 'The public API is serving an older feed than the database snapshot',
  }, cached('readerFeed'));
  const edgeDelivery = edgeProbe.level !== 'ok' ? edgeProbe : compareFeedDelivery('edge', durable.snapshot, edgeProbe.metrics.latest, now, {
    current: 'Edge feed matches the database feed snapshot', pending: 'The edge feed is serving an older article than the database snapshot',
  }, cached('edge'));
  const snapshot = confirmCheckChange({ ...edgeProbe, ...edgeDelivery, metrics: { ...edgeProbe.metrics, ...edgeDelivery.metrics } }, cached('edge'));
  const resourceCheck = host.metrics.disk >= 95 || host.metrics.memory <= 5 ? host : confirmCheckChange(host, cached('host'));
  return [website, articleApi, publishing, databaseFeed, readerFeed, snapshot, localized, origin, failover, netlifyStandby, dns, ...database, sources, backups, primary, fallback, resourceCheck, kernelMemory]
    .map(row => ({ checkedAt: new Date(now).toISOString(), ...row }));
}
