// Diagnostic only: records how council pages respond to each browser mode.
import { chromium } from 'playwright';
import { appendFile } from 'node:fs/promises';
import { calendarUrl } from './domain.mjs';

const urls = [calendarUrl, 'https://council.vancouver.ca/20261201/regu20261201ag.htm'];
const modes = [
  { name: 'headless, bundled Chromium', headless: true },
  { name: 'headed, bundled Chromium', headless: false },
  { name: 'headed, installed Chrome', headless: false, channel: 'chrome' },
];

async function probe(mode, url) {
  let browser;
  try {
    browser = await chromium.launch({ headless: mode.headless, channel: mode.channel });
    const page = await browser.newPage();
    const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    const headers = response?.headers() ?? {};
    // Give a JavaScript challenge time to finish before reading the title.
    await page.waitForTimeout(8000);
    return {
      status: response?.status(), server: headers.server, cfRay: headers['cf-ray'],
      cfMitigated: headers['cf-mitigated'], title: await page.title(),
    };
  } catch (error) {
    return { error: error.message.split('\n')[0] };
  } finally {
    await browser?.close();
  }
}

const rows = [];
for (const mode of modes) {
  for (const url of urls) {
    const result = await probe(mode, url);
    console.log(JSON.stringify({ mode: mode.name, url, ...result }));
    const cell = value => String(value ?? '').replaceAll('|', '&#124;');
    rows.push(`| ${mode.name} | ${url} | ${cell(result.status)} | ${cell(result.server)} | ` +
      `${cell(result.cfMitigated)} | ${cell(result.cfRay)} | ${cell(result.title ?? result.error)} |`);
  }
}

if (process.env.GITHUB_STEP_SUMMARY) {
  await appendFile(process.env.GITHUB_STEP_SUMMARY, [
    `### Playwright on ${process.env.RUNNER_OS}`,
    '',
    '| Mode | URL | Status | Server | cf-mitigated | cf-ray | Title or error |',
    '|---|---|---|---|---|---|---|',
    ...rows,
    '',
  ].join('\n'));
}
