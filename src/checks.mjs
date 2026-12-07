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
const edge = 'https://nutsnews-worker-0.nutsnews.workers.dev/public-feed-snapshot/status';

const checks = {
  website: ['Public website', 'Reader experience'],
  articleApi: ['Public article API', 'Reader experience'],
  publishing: ['Article publishing', 'Reader experience'],
  edge: ['Edge feed snapshot', 'Reader experience'],
  database: ['Production database', 'Ingestion and storage'],
  ingestion: ['RSS scheduler', 'Ingestion and storage'],
  sources: ['RSS sources', 'Ingestion and storage'],
  backups: ['Backend backups and restore', 'Ingestion and storage'],
  localAI: ['Home AI reviewer', 'AI curation'],
  fallback: ['OpenAI fallback', 'AI curation'],
  host: ['Observability VPS', 'Monitoring'],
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
    count: articles.length, latest, titles: articles.slice(0, 3).map(row => row.title),
  });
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

async function edgeCheck(now) {
  const data = await (await request(edge)).json();
  if (data.ready !== true || !data.articleCount) return check('edge', 'critical', 'Edge snapshot is unavailable or empty');
  const result = freshness('edge', data.refreshedAt, now, 6 * hours, 12 * hours, 'Snapshot refreshed');
  return { ...result, metrics: { ...result.metrics, articleCount: data.articleCount } };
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
  const level = ratio < 0.25 ? 'critical' : ratio < 0.60 ? 'warning' : 'ok';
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
  const load = Math.round(100 * loadavg()[0] / availableParallelism());
  const level = disk >= 95 || memory <= 5 || load >= 220 ? 'critical'
    : disk >= 85 || memory <= 12 || load >= 150 ? 'warning' : 'ok';
  return check('host', level, `Disk ${disk}% used · memory ${memory}% available · load ${load}% of CPU capacity`, { disk, memory, load });
}

export async function collect(now, stateDir, previous) {
  const cached = id => previous.find(item => item.id === id);
  const slow = (id, fn) => {
    const last = cached(id);
    return last && now - Date.parse(last.checkedAt) < 5 * minutes
      ? last : timed(id, fn, 'warning').then(row => ({ ...row, checkedAt: new Date(now).toISOString() }));
  };
  const [website, articleApi, database, publishing, snapshot, primary, fallback, sources, backups, host] = await Promise.all([
    timed('website', websiteCheck),
    timed('articleApi', articleApiCheck),
    databaseChecks(now),
    timed('publishing', () => publishingCheck(now), 'unknown'),
    timed('edge', () => edgeCheck(now)),
    timed('localAI', async () => {
      const data = await (await request(localAI)).json();
      if (data.ok === false || data.ollama?.ok === false || data.ollama?.reachable === false || data.modelAvailable === false) {
        return check('localAI', 'warning', 'Home reviewer responded but its model is unavailable');
      }
      return check('localAI', 'ok', 'Home AI health endpoint responded');
    }, 'warning'),
    timed('fallback', async () => evaluateFallback(requireRows(await backendRead('load-admin-article-review-rows', { limit: 150 })), now), 'unknown'),
    slow('sources', () => sourcesCheck(now)),
    slow('backups', backupCheck),
    timed('host', () => hostCheck(stateDir)),
  ]);
  let publishingResult = publishing;
  const publishedAt = Date.parse(publishing.metrics.latest);
  const publicAt = Date.parse(articleApi.metrics.latest);
  if (articleApi.level === 'ok' && Number.isFinite(publishedAt) && Number.isFinite(publicAt) && publishedAt - publicAt >= 30 * minutes && now - publishedAt >= 10 * minutes) {
    publishingResult = check('publishing', 'critical', 'Newer stories exist in the database but have not reached the public API', { ...publishing.metrics, publicLatest: articleApi.metrics.latest });
  }
  return [website, articleApi, publishingResult, snapshot, ...database, sources, backups, primary, fallback, host]
    .map(row => ({ checkedAt: new Date(now).toISOString(), ...row }));
}
