import { mkdir, rename, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const alertLevels = new Set(['warning', 'critical']);
const reportTime = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', hourCycle: 'h23',
});

export function newState() {
  return { version: 1, generatedAt: null, checks: [], incidents: {}, history: [], outbox: [], reportDate: null, email: null };
}

export async function loadState(directory) {
  try {
    const parsed = JSON.parse(await readFile(join(directory, 'state.json'), 'utf8'));
    if (parsed.version !== 1 || !Array.isArray(parsed.checks) || !Array.isArray(parsed.outbox)) throw new Error('Unsupported state format');
    return parsed;
  } catch (error) {
    if (error.code === 'ENOENT') return newState();
    throw error;
  }
}

export async function saveState(directory, state) {
  await mkdir(directory, { recursive: true, mode: 0o750 });
  const temporary = join(directory, 'state.next.json');
  await writeFile(temporary, JSON.stringify(state), { mode: 0o640 });
  await rename(temporary, join(directory, 'state.json'));
}

const reportStamp = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York', dateStyle: 'medium', timeStyle: 'short',
});

export function detailedReport(state) {
  const rows = state.checks.flatMap(row => {
    const values = Object.keys(row.metrics ?? {}).length ? '    ' + JSON.stringify(row.metrics) : null;
    return [`${row.level.toUpperCase()} | ${row.label} | ${row.detail}${row.durationMs === undefined ? '' : ` | ${row.durationMs} ms`}`, values].filter(Boolean);
  });
  const incidents = state.history.filter(event => Date.parse(state.generatedAt) - Date.parse(event.at) < 86_400_000);
  return [
    `NutsNews status for ${reportStamp.format(new Date(state.generatedAt))} ET`,
    '',
    ...rows,
    '',
    'Incident activity in the last 24 hours',
    ...(incidents.length ? incidents.slice(0, 20).map(event => `${reportStamp.format(new Date(event.at))} ET | ${event.level.toUpperCase()} | ${event.label} | ${event.detail}`) : ['No changes recorded.']),
    '',
    'Dashboard https://observability.nutsnews.com/',
  ].join('\n');
}

export function updateState(state, checks, now, reportHour = 8) {
  const iso = new Date(now).toISOString();
  state.generatedAt = iso;
  state.checks = checks;
  const changes = [];
  for (const row of checks) {
    const active = state.incidents[row.id];
    if (alertLevels.has(row.level)) {
      if (active?.level !== row.level) {
        state.incidents[row.id] = { level: row.level, since: active?.since ?? iso };
        changes.push({ id: row.id, label: row.label, level: row.level, detail: row.detail, at: iso });
      }
    } else if (row.level === 'ok' && active) {
      delete state.incidents[row.id];
      changes.push({ id: row.id, label: row.label, level: 'recovered', detail: row.detail, at: iso });
    }
  }

  if (changes.length) {
    state.history = [...changes, ...state.history].slice(0, 200);
    const emailChanges = changes.filter(event => event.id !== 'email');
    if (emailChanges.length) {
      const priority = emailChanges.some(event => event.level === 'critical') ? 'Critical'
        : emailChanges.some(event => event.level === 'warning') ? 'Warning' : 'Recovered';
      state.outbox.push({
        id: `incident/${iso}`,
        kind: 'incident',
        subject: `[NutsNews] ${priority} · ${emailChanges.map(event => event.label).join(', ')}`.slice(0, 220),
        text: [
          `NutsNews incident update at ${reportStamp.format(new Date(now))} ET`,
          '',
          ...emailChanges.map(event => `${event.level.toUpperCase()} | ${event.label}\n${event.detail}`),
          '',
          'Dashboard https://observability.nutsnews.com/',
        ].join('\n'),
        queuedAt: iso,
      });
    }
  }

  const local = Object.fromEntries(reportTime.formatToParts(new Date(now)).map(part => [part.type, part.value]));
  const date = `${local.year}-${local.month}-${local.day}`;
  if (Number(local.hour) >= reportHour && state.reportDate !== date) {
    state.reportDate = date;
    state.outbox.push({ id: `daily/${date}`, kind: 'daily', subject: `[NutsNews] Daily status · ${date}`, text: detailedReport(state), queuedAt: iso });
  }
  return state;
}
