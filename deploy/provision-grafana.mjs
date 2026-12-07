const { GRAFANA_URL, GRAFANA_TOKEN, SYNTHETICS_TOKEN, PROMETHEUS_UID = 'grafanacloud-prom' } = process.env;
const root = 'https://synthetic-monitoring-api-us-east-3.grafana.net/api/v1';
const target = 'https://observability.nutsnews.com/healthz';
const job = 'nutsnews_observability_heartbeat';
const folderUID = 'nutsnews-observability';
const uid = 'nn-observability-vps-heartbeat';
const receiver = 'NutsNews operations email';
const ruleGroup = 'NutsNews independent heartbeat';

async function call(address, token, options = {}) {
  if (!token) throw new Error('API token is required');
  const response = await fetch(address, {
    method: options.method || 'GET',
    redirect: 'error',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: options.body ? JSON.stringify(options.body) : undefined,
    signal: AbortSignal.timeout(12000),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok) {
    const message = typeof result?.message === 'string' ? result.message : typeof result?.msg === 'string' ? result.msg : '';
    throw new Error(`API returned HTTP ${response.status} ${message}`.trim());
  }
  return result;
}

async function probe() {
  const checks = await call(root + '/check', SYNTHETICS_TOKEN);
  const existing = checks.find(item => item.job === job);
  if (existing) {
    if (existing.target !== target || !existing.enabled) throw new Error('Existing heartbeat check differs from the expected target or is disabled');
    console.log(`Heartbeat probe already enabled: ${existing.id}`);
    return;
  }
  const payload = {
    target, job, enabled: true, frequency: 120000, timeout: 10000, probes: [12],
    labels: [
      { name: 'deployment_environment', value: 'production' },
      { name: 'service', value: 'nutsnews-observability' },
      { name: 'service_namespace', value: 'nutsnews' },
    ],
    settings: { http: { ipVersion: 'V4', method: 'GET', noFollowRedirects: true, failIfNotSSL: true, validStatusCodes: [200], failIfBodyNotMatchesRegexp: ['^ok'] } },
    basicMetricsOnly: true, alertSensitivity: 'none', folderUid: folderUID,
    description: 'Tests whether the NutsNews observability dashboard and collector are reachable and fresh.',
  };
  const result = await call(root + '/check/add', SYNTHETICS_TOKEN, { method: 'POST', body: payload });
  console.log(`Heartbeat probe enabled: ${result.id}`);
}

async function alert() {
  if (!GRAFANA_URL) throw new Error('GRAFANA_URL is required');
  const url = new URL('/api/v1/provisioning/alert-rules', GRAFANA_URL).toString();
  const list = await call(url, GRAFANA_TOKEN);
  if (list.some(rule => rule.uid === uid)) {
    console.log(`Heartbeat alert already exists: ${uid}`);
    return;
  }
  const expr = `(1 - max(last_over_time(probe_success{job="${job}",instance="${target}"}[4m]))) or vector(1)`;
  const payload = {
    uid, orgID: 1, folderUID, ruleGroup, title: 'NutsNews observability heartbeat unavailable', condition: 'C', for: '0s',
    noDataState: 'Alerting', execErrState: 'Error', isPaused: false,
    labels: { severity: 'critical', service: 'nutsnews-observability', deployment_environment: 'production' },
    annotations: { summary: 'The external probe failed or has produced no sample for four minutes.', description: 'Check the NutsNews VPS, Cloudflare Tunnel, monitor and web services. The heartbeat also fails when the collector state is stale or email delivery has been failing for more than five minutes.' },
    notification_settings: { receiver, group_wait: '10s', group_interval: '5m', repeat_interval: '4h', group_by: ['alertname'] },
    data: [
      { refId: 'A', queryType: '', relativeTimeRange: { from: 300, to: 0 }, datasourceUid: PROMETHEUS_UID, model: { datasource: { type: 'prometheus', uid: PROMETHEUS_UID }, expr, instant: true, range: false, refId: 'A', intervalMs: 1000, maxDataPoints: 1000 } },
      { refId: 'C', queryType: '', relativeTimeRange: { from: 0, to: 0 }, datasourceUid: '-100', model: {
        datasource: { type: '__expr__', uid: '-100' }, expression: 'A', refId: 'C', type: 'threshold',
        conditions: [{ evaluator: { params: [0], type: 'gt' }, operator: { type: 'and' }, query: { params: ['C'] }, reducer: { params: [], type: 'last' }, type: 'query' }],
      } },
    ],
  };
  const result = await call(url, GRAFANA_TOKEN, { method: 'POST', body: payload });
  console.log(`Independent email alert provisioned: ${result.uid}`);
}

const command = process.argv[2];
if (command === 'probe') await probe();
else if (command === 'alert') await alert();
else throw new Error('Choose probe or alert. Enable the probe and confirm its first healthy sample before enabling the alert.');
