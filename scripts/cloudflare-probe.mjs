// Diagnostic only: finds which collector behavior triggers Cloudflare 403s.
// Every scenario uses headed bundled Chromium, as the collector does.
import { chromium } from 'playwright';
import { appendFile, mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { calendarUrl } from './domain.mjs';
import { collect } from './collect.mjs';

const agendaUrl = 'https://council.vancouver.ca/20261201/regu20261201ag.htm';
// Each scenario's steps share one browser session.
const scenarios = [
  { name: 'fresh session, no referer', steps: [{ url: agendaUrl }] },
  { name: 'fresh session, forced referer', steps: [{ url: agendaUrl, referer: calendarUrl }] },
  { name: 'shared session, no referer', steps: [{ url: calendarUrl }, { url: agendaUrl }] },
  {
    name: 'shared session, forced referer',
    steps: [{ url: calendarUrl, referer: calendarUrl }, { url: agendaUrl, referer: calendarUrl }],
  },
];

async function visit(page, { url, referer }) {
  try {
    const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000, referer });
    const headers = response?.headers() ?? {};
    return { status: response?.status(), cfRay: headers['cf-ray'], title: await page.title() };
  } catch (error) {
    return { error: error.message.split('\n')[0] };
  }
}

const rows = [];
const cell = value => String(value ?? '').replaceAll('|', '&#124;');
function record(scenario, step, result) {
  console.log(JSON.stringify({ scenario, step, ...result }));
  rows.push(`| ${cell(scenario)} | ${cell(step)} | ${cell(result.status)} | ${cell(result.cfRay)} | ` +
    `${cell(result.title ?? result.error)} |`);
}

for (const scenario of scenarios) {
  const browser = await chromium.launch({ headless: false });
  try {
    const page = await browser.newPage();
    for (const step of scenario.steps) {
      record(scenario.name, `${step.url}${step.referer ? ' (referer)' : ''}`, await visit(page, step));
    }
  } finally {
    await browser.close();
  }
}

// Reproduce the real run: calendar search, pagination, then each meeting page.
process.env.HEADED = '1';
try {
  const root = await mkdtemp(path.join(os.tmpdir(), 'probe-'));
  const manifest = await collect(root);
  record('full collector', 'collect()', { title: `ok: ${manifest.pending.length} pending` });
} catch (error) {
  record('full collector', 'collect()', { error: error.message.split('\n')[0] });
}

if (process.env.GITHUB_STEP_SUMMARY) {
  await appendFile(process.env.GITHUB_STEP_SUMMARY, [
    `### Playwright on ${process.env.RUNNER_OS}`,
    '',
    '| Scenario | Step | Status | cf-ray | Title or error |',
    '|---|---|---|---|---|',
    ...rows,
    '',
  ].join('\n'));
}
