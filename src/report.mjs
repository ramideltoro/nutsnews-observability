const dashboardUrl = 'https://observability.nutsnews.com/';
const timeZone = 'America/New_York';
const calendarDate = new Intl.DateTimeFormat('en-CA', { timeZone, dateStyle: 'short' });
const reportDate = new Intl.DateTimeFormat('en-US', { timeZone, dateStyle: 'full' });
const reportTime = new Intl.DateTimeFormat('en-US', { timeZone, timeStyle: 'short' });
const eventTime = new Intl.DateTimeFormat('en-US', { timeZone, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const chartDate = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' });
const chartDay = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short' });
const countNumber = new Intl.NumberFormat('en-US');
const palette = {
  ink: '#26211d', muted: '#60574e', paper: '#ffffff', canvas: '#f5f1eb',
  line: '#e8e0d7', accent: '#7d3d20', bar: '#a9562e', track: '#eee6db',
  ok: { label: 'Healthy', fg: '#145f45', bg: '#e8f5ed' },
  warning: { label: 'Degraded', fg: '#784707', bg: '#fff1d0' },
  critical: { label: 'Critical', fg: '#922e29', bg: '#fde9e6' },
  unknown: { label: 'Unknown', fg: '#534b44', bg: '#f1ede7' },
  recovered: { label: 'Recovered', fg: '#145f45', bg: '#e8f5ed' },
};
const table = 'role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"';
const dayMs = 86_400_000;

function escape(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char]);
}

export function easternDate(value) {
  return calendarDate.format(value);
}

export function publishingDays(now) {
  // Treat the local calendar date as a UTC calendar key before stepping through dates.
  const date = Date.parse(easternDate(now) + 'T00:00:00Z');
  return Array.from({ length: 7 }, (_, index) => new Date(date - (6 - index) * dayMs).toISOString().slice(0, 10));
}

function showCount(value) {
  return Number.isFinite(value) ? countNumber.format(value) : '—';
}

function showPercent(value) {
  return Number.isFinite(value) ? `${Math.round(value)}%` : '—';
}

function status(level) {
  return palette[level] ?? palette.unknown;
}

function describeCheck(row, checks) {
  if (row.id === 'localAI' && row.level === 'warning' && row.detail === 'HTTP 530') {
    const fallbackWorks = checks.some(check => check.id === 'fallback' && check.level === 'ok');
    return 'The primary AI endpoint is unreachable (HTTP 530).' + (fallbackWorks ? ' OpenAI fallback is working.' : '');
  }
  return row.detail;
}

function model(state, publicationHistory) {
  const now = Date.parse(state.generatedAt);
  const checks = state.checks.map(row => {
    const active = state.incidents?.[row.id];
    const detail = describeCheck(row, state.checks);
    if (row.level === 'unknown' && active && ['warning', 'critical'].includes(active.level)) {
      return { ...row, level: active.level, detail: `${detail}. The previous incident is still open.` };
    }
    return { ...row, detail };
  });
  const issues = checks.filter(row => ['critical', 'warning'].includes(row.level))
    .sort((a, b) => Number(b.level === 'critical') - Number(a.level === 'critical'));
  const healthy = checks.filter(row => row.level === 'ok').length;
  const unknown = checks.length - healthy - issues.length;
  const overall = issues[0]?.level ?? (unknown || !checks.length ? 'unknown' : 'ok');
  const healthMetrics = id => checks.find(row => row.id === id)?.metrics ?? {};
  const sources = healthMetrics('sources');
  const publishing = healthMetrics('publishing');
  const host = healthMetrics('host');
  const disk = host.disk;
  const memory = Number.isFinite(host.memory) ? 100 - host.memory : null;
  const rss = sources.active > 0 && Number.isFinite(sources.healthy) ? 100 * sources.healthy / sources.active : null;
  const trends = publicationHistory?.days ?? null;
  const latest = publishing.latest ? Date.parse(publishing.latest) : NaN;
  const groups = Map.groupBy(checks, row => row.group);
  const events = state.history.filter(event => {
    const delta = now - Date.parse(event.at);
    return delta >= 0 && delta < dayMs;
  }).slice(0, 6);
  const priority = issues.length
    ? `${issues.length} ${issues.length === 1 ? 'check needs' : 'checks need'} attention`
    : overall === 'ok' ? 'All checks healthy' : 'Some checks need more data';
  return {
    now, checks, issues, overall, healthy, unknown, priority, groups, events, sources, rss, disk, memory, publishing,
    titles: (healthMetrics('articleApi').titles ?? []).slice(0, 3),
    latest: Number.isFinite(latest) ? `${eventTime.format(latest)} ET` : null,
    trends,
  };
}

function pill(level) {
  const color = status(level);
  return `<span style="display:inline-block;padding:4px 9px;border-radius:5px;background-color:${color.bg};color:${color.fg};font-size:12px;font-weight:bold;line-height:16px;white-space:nowrap;">${color.label}</span>`;
}

function section(title, content) {
  return `<tr><td class="edge" style="padding:21px 24px;border-top:1px solid ${palette.line};"><h2 style="margin:0 0 12px;color:${palette.ink};font-size:18px;line-height:24px;">${title}</h2>${content}</td></tr>`;
}

function pillRow(label, level, detail, indent = false) {
  const pad = indent ? '8px 0' : '10px 0';
  return `<tr><td valign="top" style="padding:${pad};color:${palette.ink};font-size:14px;line-height:20px;border-top:1px solid ${palette.line};"><strong>${escape(label)}</strong>${detail ? `<div style="margin-top:3px;font-size:13px;line-height:19px;color:${palette.muted};">${escape(detail)}</div>` : ''}</td><td align="right" valign="top" style="padding:${pad};padding-left:8px;border-top:1px solid ${palette.line};">${pill(level)}</td></tr>`;
}

function publicationChart(days, now) {
  if (!days?.length) {
    return `<p style="margin:0;color:${palette.muted};font-size:14px;">Daily publishing history is unavailable for this report.</p>`;
  }
  const max = Math.max(...days.map(day => day.count), 1);
  const bars = days.map((day, index) => {
    const date = new Date(day.date + 'T00:00:00Z');
    const today = index === days.length - 1;
    const height = day.count === 0 ? 2 : Math.max(6, Math.round(56 * day.count / max));
    const fill = !day.count ? palette.line : today ? palette.accent : palette.bar;
    return `<td width="14%" align="center" valign="bottom" style="padding:0 2px;text-align:center;">
      <div style="font-size:13px;font-weight:bold;color:${palette.ink};line-height:19px;">${showCount(day.count)}</div>
      <table role="presentation" align="center" cellpadding="0" cellspacing="0" border="0" width="19" style="width:19px;"><tr><td height="${height}" bgcolor="${fill}" style="height:${height}px;background-color:${fill};border-radius:3px 3px 0 0;font-size:1px;line-height:1px;">&nbsp;</td></tr></table>
      <div style="padding-top:5px;border-top:1px solid ${palette.line};font-size:12px;font-weight:${today ? 'bold' : 'normal'};line-height:17px;color:${today ? palette.accent : palette.muted};">${today ? 'Today' : chartDay.format(date)}<br>${date.getUTCDate()}</div></td>`;
  }).join('');
  return `<p style="margin:0 0 10px;color:${palette.muted};font-size:13px;line-height:19px;">${chartDate.format(Date.parse(days[0].date + 'T00:00:00Z'))} to ${chartDate.format(Date.parse(days.at(-1).date + 'T00:00:00Z'))} · Today through ${reportTime.format(now)} ET</p><table ${table} style="table-layout:fixed;"><tr>${bars}</tr></table>`;
}

function meter(label, value, note, color, unfilled = palette.track) {
  const percent = Number.isFinite(value) ? Math.min(100, Math.max(0, Math.round(value))) : 0;
  const fill = percent ? `<td height="8" width="${percent}%" bgcolor="${color}" style="height:8px;background-color:${color};font-size:1px;line-height:1px;">&nbsp;</td>` : '';
  const track = percent < 100 ? `<td height="8" bgcolor="${unfilled}" style="height:8px;background-color:${unfilled};font-size:1px;line-height:1px;">&nbsp;</td>` : '';
  return `<table ${table} style="margin-bottom:12px;"><tr><td style="padding-bottom:5px;font-size:14px;font-weight:bold;line-height:20px;color:${palette.ink};">${label}</td><td align="right" style="padding-bottom:5px;font-size:14px;font-weight:bold;line-height:20px;color:${palette.ink};">${showPercent(value)}</td></tr><tr><td colspan="2"><table ${table} style="table-layout:fixed;"><tr>${fill}${track}</tr></table></td></tr>${note ? `<tr><td colspan="2" style="padding-top:5px;color:${palette.muted};font-size:13px;line-height:18px;">${escape(note)}</td></tr>` : ''}</table>`;
}

function sourceNote(m) {
  if (!Number.isFinite(m.rss)) return 'RSS source status is unavailable';
  const failed = m.sources.active - m.sources.healthy;
  return `${m.sources.healthy} of ${m.sources.active} RSS feeds succeeded on their latest check${failed ? ` · ${failed} need review` : ''}`;
}

function sourceDetails(m) {
  return (m.sources.problems ?? []).reduce((groups, entry) => {
    const names = groups.get(entry.status) ?? [];
    names.push(entry.source);
    groups.set(entry.status, names);
    return groups;
  }, new Map());
}

function htmlReport(m) {
  const stats = [`${m.healthy} of ${m.checks.length} checks healthy`, ...(m.unknown ? [`${m.unknown} unknown`] : [])].join(' · ');
  const firstIssueRows = m.issues.map(row => pillRow(row.label, row.level, row.detail)).join('');
  const statusRows = [...m.groups].map(([group, rows]) => `<tr><td colspan="2" style="padding:12px 0 6px;color:${palette.muted};font-size:12px;font-weight:bold;">${escape(group)}</td></tr>${rows.map(row => pillRow(row.label, row.level, row.detail, true)).join('')}`).join('');
  const eventRows = m.events.map(event => pillRow(event.label, event.level, `${eventTime.format(Date.parse(event.at))} ET · ${event.detail}`)).join('');
  const groupRows = [...sourceDetails(m)].map(([failure, names]) => `<p style="margin:8px 0 0;color:${palette.muted};font-size:13px;line-height:19px;"><strong style="color:${palette.ink};">${escape(failure)}</strong> · ${names.map(escape).join(', ')}</p>`).join('');
  const overview = status(m.overall);
  const inboxPreview = `${m.priority}. ${showCount(m.publishing.last24Hours)} articles published in the past 24 hours.`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>NutsNews Daily Status</title>
<style>@media screen and (max-width:480px){.edge{padding-left:16px!important;padding-right:16px!important}.canvas{padding:0!important}.heading{font-size:27px!important}}</style></head>
<body style="margin:0;padding:0;background-color:${palette.canvas};-webkit-text-size-adjust:100%;font-family:Arial,Helvetica,sans-serif;color:${palette.ink};">
<div style="display:none;max-height:0;max-width:0;overflow:hidden;opacity:0;font-size:1px;line-height:1px;mso-hide:all;">${escape(inboxPreview)}</div>
<table ${table} bgcolor="${palette.canvas}"><tr><td class="canvas" align="center" style="padding:20px 10px;">
<table ${table} bgcolor="${palette.paper}" style="max-width:580px;background-color:${palette.paper};border:1px solid ${palette.line};">
<tr><td class="edge" bgcolor="#492c20" style="padding:22px 24px 24px;background-color:#492c20;color:#fff7ee;">
  <div style="font-size:14px;font-weight:bold;color:#f5ceaa;">NutsNews Observability</div>
  <h1 class="heading" style="margin:6px 0 4px;font-size:32px;line-height:37px;color:#fff7ee;">Daily status</h1>
  <div style="font-size:14px;line-height:20px;color:#f5dec9;">${reportDate.format(m.now)} · ${reportTime.format(m.now)} ET</div>
</td></tr>
<tr><td class="edge" style="padding:19px 24px;border-bottom:1px solid ${palette.line};">
  <table ${table} bgcolor="${overview.bg}" style="background-color:${overview.bg};border-radius:8px;"><tr><td style="padding:13px 14px;color:${overview.fg};">
    <div style="font-weight:bold;font-size:18px;line-height:24px;">${m.priority}</div><div style="font-size:13px;line-height:20px;">${stats}</div>
  </td></tr></table>
  ${m.issues.length ? `<table ${table} style="margin-top:12px;">${firstIssueRows}</table>` : ''}
</td></tr>
<tr><td class="edge" style="padding:17px 24px 19px;">
  <table ${table} style="table-layout:fixed;"><tr>
    <td width="50%" valign="top" style="padding-right:10px;"><div style="color:${palette.accent};font-size:27px;line-height:32px;font-weight:bold;">${showCount(m.publishing.last24Hours)}</div><div style="color:${palette.muted};font-size:13px;line-height:18px;">Articles in the past 24 hours</div></td>
    <td width="50%" valign="top" style="padding-left:13px;border-left:1px solid ${palette.line};"><div style="color:${palette.accent};font-size:27px;line-height:32px;font-weight:bold;">${showCount(m.publishing.last7Days)}</div><div style="color:${palette.muted};font-size:13px;line-height:18px;">Articles in the past 7 days</div></td>
  </tr></table>
  ${m.latest ? `<p style="margin:10px 0 0;font-size:13px;line-height:18px;color:${palette.muted};">Latest publication · ${escape(m.latest)}</p>` : ''}
</td></tr>
${section('Publishing by day', publicationChart(m.trends, m.now))}
${section('Feed and server health', meter('RSS fetch success', m.rss, sourceNote(m), '#397c5d', '#f8deb0') + meter('Disk used', m.disk, '', palette.bar) + meter('Memory used', m.memory, '', '#657580') + groupRows)}
${m.titles.length ? section('Latest public stories', `<ul style="margin:0;padding:0 0 0 19px;color:${palette.ink};font-size:14px;line-height:21px;">${m.titles.map(title => `<li style="margin:0 0 6px;">${escape(title)}</li>`).join('')}</ul>`) : ''}
${section('Component checks', `<table ${table}>${statusRows}</table>`)}
${section('Incident activity · past 24 hours', eventRows ? `<table ${table}>${eventRows}</table>` : `<p style="margin:0;color:${palette.muted};font-size:14px;">No incident changes recorded.</p>`)}
<tr><td class="edge" style="padding:20px 24px;border-top:1px solid ${palette.line};"><a href="${dashboardUrl}" style="display:inline-block;padding:11px 15px;background-color:${palette.accent};color:#ffffff;border-radius:5px;font-size:14px;font-weight:bold;text-decoration:none;">Open observability dashboard</a></td></tr>
</table>
</td></tr></table>
</body></html>`;
}

function textReport(m) {
  return [
    'NutsNews Daily Status',
    `${reportDate.format(m.now)} · ${reportTime.format(m.now)} ET`,
    '',
    `${m.priority} · ${m.healthy} healthy · ${m.unknown} unknown`,
    ...m.issues.map(row => `• ${row.label} — ${status(row.level).label}. ${row.detail}`),
    '',
    'PUBLISHING',
    `${showCount(m.publishing.last24Hours)} articles in the past 24 hours · ${showCount(m.publishing.last7Days)} in the past 7 days`,
    ...(m.latest ? [`Latest publication · ${m.latest}`] : []),
    ...(m.trends ? m.trends.map(day => `${chartDate.format(Date.parse(day.date + 'T00:00:00Z'))} · ${showCount(day.count)} public articles`) : ['Daily publishing history is unavailable.']),
    '',
    'FEED AND SERVER HEALTH',
    sourceNote(m),
    `Disk used ${showPercent(m.disk)} · Memory used ${showPercent(m.memory)}`,
    ...[...sourceDetails(m)].map(([failure, names]) => `${failure} · ${names.join(', ')}`),
    '',
    ...(m.titles.length ? ['LATEST PUBLIC STORIES', ...m.titles.map(title => '• ' + title), ''] : []),
    'COMPONENT CHECKS',
    ...[...m.groups].flatMap(([group, rows]) => [group, ...rows.map(row => `• ${row.label} — ${status(row.level).label}. ${row.detail}`), '']),
    'INCIDENT ACTIVITY · PAST 24 HOURS',
    ...(m.events.length ? m.events.map(event => `• ${eventTime.format(Date.parse(event.at))} ET · ${event.label} — ${status(event.level).label}. ${event.detail}`) : ['No incident changes recorded.']),
    '',
    'Observability dashboard',
    dashboardUrl,
  ].join('\n');
}

export function renderDailyReport(state, publicationHistory = null) {
  const data = model(state, publicationHistory);
  return { text: textReport(data), html: htmlReport(data) };
}
