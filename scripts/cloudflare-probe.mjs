// Diagnostic only: compare a PDF tab navigation with an unauthenticated fetch.
import { chromium } from 'playwright';
import { appendFile } from 'node:fs/promises';
import { calendarUrl, councilUrl } from './domain.mjs';
import { traceResource } from './request-trace.mjs';

const meetingUrl = 'https://council.vancouver.ca/20261201/regu20261201ag.htm';

function safeUrl(value) {
  const url = new URL(value);
  return `${url.origin}${url.pathname}`;
}

const results = [];
function record(step, result) {
  const row = { step, ...result };
  results.push(row);
  console.log(JSON.stringify(row));
}

const browser = await chromium.launch({ headless: false });
let stopTrace;
let documentPage;
try {
  const context = await browser.newContext();
  const page = await context.newPage();
  let requestCount = 0;
  let vancouverRequestCount = 0;
  context.on('request', request => {
    requestCount++;
    if (new URL(request.url()).hostname.endsWith('.vancouver.ca')) vancouverRequestCount++;
  });

  const calendarResponse = await page.goto(calendarUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
  record('calendar page', {
    status: calendarResponse?.status(),
    url: safeUrl(calendarResponse?.url() ?? calendarUrl),
    cfRay: calendarResponse?.headers()['cf-ray'] ?? null,
  });

  await context.clearCookies({ name: 'cf_clearance' });
  const meetingResponse = await page.goto(meetingUrl, {
    waitUntil: 'domcontentloaded',
    timeout: 60000,
    referer: calendarUrl,
  });
  record('meeting page', {
    status: meetingResponse?.status(),
    url: safeUrl(meetingResponse?.url() ?? meetingUrl),
    cfRay: meetingResponse?.headers()['cf-ray'] ?? null,
  });

  if (!meetingResponse?.ok()) throw new Error(`Meeting page returned ${meetingResponse?.status()}`);
  const link = page.getByRole('link', { name: /download the agenda/i }).first();
  if (await link.count() === 0) throw new Error('Meeting page has no agenda PDF link');
  const pdfUrl = councilUrl(await link.getAttribute('href'), page.url());
  stopTrace = traceResource(context, pdfUrl, event => record(`PDF ${event.type}`, event));

  await link.evaluate(anchor => { anchor.target = '_blank'; });
  await context.clearCookies({ name: 'cf_clearance' });
  [documentPage] = await Promise.all([
    context.waitForEvent('page', { timeout: 30000 }),
    link.click({ timeout: 30000 }),
  ]);

  const fetchResult = await page.evaluate(async url => {
    const response = await fetch(url, { credentials: 'omit', signal: AbortSignal.timeout(60000) });
    const bytes = new Uint8Array(await response.arrayBuffer());
    const finalUrl = new URL(response.url);
    return {
      status: response.status,
      url: `${finalUrl.origin}${finalUrl.pathname}`,
      redirected: response.redirected,
      contentType: response.headers.get('content-type'),
      cfRay: response.headers.get('cf-ray'),
      bytes: bytes.length,
      pdfSignature: new TextDecoder().decode(bytes.slice(0, 5)),
    };
  }, pdfUrl);
  record('credential-free fetch result', fetchResult);

  record('request counts', { total: requestCount, vancouverCa: vancouverRequestCount });
} catch (error) {
  record('probe error', { error: error.message.split('\n')[0] });
} finally {
  stopTrace?.();
  await documentPage?.close();
  await browser.close();
}

if (process.env.GITHUB_STEP_SUMMARY) {
  const cell = value => String(value ?? '').replaceAll('|', '&#124;');
  const rows = results.map(row => `| ${cell(row.step)} | ${cell(row.status)} | ${cell(row.cfRay)} | ` +
    `${cell(row.url)} | ${cell(row.redirectChain?.join(' -> ') ?? row.note ?? row.error)} |`);
  await appendFile(process.env.GITHUB_STEP_SUMMARY, [
    `### Single-PDF Cloudflare probe (${process.env.RUNNER_OS})`,
    '',
    '| Step | Status | cf-ray | URL | Redirect chain or detail |',
    '|---|---:|---|---|---|',
    ...rows,
    '',
  ].join('\n'));
}
