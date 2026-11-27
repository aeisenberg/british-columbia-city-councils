import { chromium } from 'playwright';
import { PDFParse } from 'pdf-parse';
import { mkdir, readFile, writeFile, stat, appendFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { calendarUrl, councilUrl, dateWindow, digest, meetingFromLink, requirePdf, vancouverToday } from './domain.mjs';
import { traceResource } from './request-trace.mjs';
import { archiveFiles, validateArchive } from './validate.mjs';

async function exists(file) {
  try {
    const info = await stat(file);
    if (!info.isFile()) throw new Error(`Expected regular file: ${file}`);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

function logRequest(url, status, cfRay) {
  console.log(`${new Date().toISOString()} ${status} ${url}${cfRay ? ` cf-ray=${cfRay}` : ''}`);
}

// Both vancouver.ca hosts set cf_clearance on .vancouver.ca, and Cloudflare
// blocks council.vancouver.ca requests that carry it. Requests without it pass.
async function dropClearance(page) {
  await page.context().clearCookies({ name: 'cf_clearance' });
}

async function checkedPage(page, url) {
  await dropClearance(page);
  const response = await page.goto(councilUrl(url), {
    waitUntil: 'domcontentloaded', timeout: 60000, referer: calendarUrl,
  });
  const cfRay = response?.headers()['cf-ray'];
  logRequest(url, response?.status(), cfRay);
  const title = await page.title();
  if (!response?.ok()) {
    throw new Error(`Council page returned ${response?.status()}: ${url} (title: ${title}; cf-ray: ${cfRay})`);
  }
  // Reject redirects away from the allow-listed council hosts.
  councilUrl(page.url());
  if (/attention required|just a moment/i.test(title)) {
    throw new Error(`Cloudflare blocked ${url} (title: ${title}; cf-ray: ${cfRay})`);
  }
}

// The calendar loads meetings from api.vancouver.ca. Analytics and font
// requests can stay open, so wait only until API requests are quiet.
async function settleCalendarApi(page, action, quietMs = 1000, timeoutMs = 60000) {
  const context = page.context();
  const pending = new Set();
  const failures = [];
  const isApi = request => new URL(request.url()).hostname === 'api.vancouver.ca';
  const started = request => { if (isApi(request)) pending.add(request); };
  const finished = request => pending.delete(request);
  const failed = request => {
    if (pending.delete(request)) failures.push(`${request.failure()?.errorText}: ${request.url()}`);
  };
  const responded = response => {
    if (!isApi(response.request())) return;
    const cfRay = response.headers()['cf-ray'];
    logRequest(response.url(), response.status(), cfRay);
    if (!response.ok()) failures.push(`${response.status()}: ${response.url()} (cf-ray: ${cfRay})`);
  };
  context.on('request', started);
  context.on('requestfinished', finished);
  context.on('requestfailed', failed);
  context.on('response', responded);
  try {
    await action();
    const deadline = Date.now() + timeoutMs;
    let quietSince = Date.now();
    while (Date.now() - quietSince < quietMs) {
      if (Date.now() > deadline) throw new Error('Council calendar API requests did not finish');
      if (pending.size > 0) quietSince = Date.now();
      await page.waitForTimeout(100);
    }
    if (failures.length > 0) throw new Error(`Council calendar API failed: ${failures.join('; ')}`);
  } finally {
    context.off('request', started);
    context.off('requestfinished', finished);
    context.off('requestfailed', failed);
    context.off('response', responded);
  }
}

async function discover(page, window) {
  await checkedPage(page, calendarUrl);
  await page.getByRole('button', { name: 'By date', exact: true }).click();
  // The calendar expects YYYY/MM/DD and commits each date on Tab.
  await page.locator('#searchDateRange-start-input-id').fill(window.start.replaceAll('-', '/'));
  await page.locator('#searchDateRange-start-input-id').press('Tab');
  await page.locator('#searchDateRange-end-input-id').fill(window.end.replaceAll('-', '/'));
  await page.locator('#searchDateRange-end-input-id').press('Tab');
  await settleCalendarApi(page, () => page.getByRole('button', { name: 'Display', exact: true }).click());
  const meetings = new Map();
  const pages = new Set();
  for (;;) {
    const table = page.locator('tbody');
    const signature = await table.innerHTML();
    if (pages.has(signature)) throw new Error('Calendar pagination repeated a page');
    pages.add(signature);
    const links = await table.locator('tr a[href]').filter({ hasText: /agenda and minutes/i })
      .evaluateAll(elements => elements.map(anchor => anchor.href));
    for (const url of links) {
      const meeting = meetingFromLink(url, window);
      if (meeting) meetings.set(meeting.url, meeting);
    }
    const next = page.getByTitle('Go to the next page', { exact: true });
    if (await next.getAttribute('aria-disabled') === 'true') break;
    await next.click();
    await page.waitForFunction(previous => {
      return document.querySelector('tbody')?.innerHTML !== previous;
    }, signature);
  }
  return [...meetings.values()].sort((a, b) => a.url.localeCompare(b.url));
}

// Cloudflare can block a PDF on the runner after other PDFs succeed.
async function fetchPdf(page, url, retryDelayMs) {
  for (let attempt = 1; ; attempt++) {
    const result = await page.evaluate(async href => {
      const response = await fetch(href, { credentials: 'omit', signal: AbortSignal.timeout(60000) });
      const cfRay = response.headers.get('cf-ray');
      if (!response.ok) return { status: response.status, cfRay };
      return { status: response.status, cfRay, data: [...new Uint8Array(await response.arrayBuffer())] };
    }, url);
    if (result.status !== 403 || attempt === 3) return result;
    logRequest(url, `403 attempt ${attempt}; retrying in ${retryDelayMs} ms`, result.cfRay);
    await page.waitForTimeout(retryDelayMs);
  }
}

async function clickPdf(page, link, retryDelayMs) {
  const url = councilUrl(await link.getAttribute('href'), page.url());
  if (new URL(url).origin !== new URL(page.url()).origin) {
    throw new Error(`Cross-origin PDF download is unsupported: ${url}`);
  }
  // Keep the agenda tab available while the linked document opens.
  await link.evaluate(anchor => { anchor.target = '_blank'; });
  await dropClearance(page);
  const stopTrace = traceResource(page.context(), url, record => console.log(
    `${new Date().toISOString()} PDF ${JSON.stringify(record)}`,
  ));
  let documentPage;
  try {
    [documentPage] = await Promise.all([
      page.context().waitForEvent('page', { timeout: 60000 }),
      link.click({ timeout: 60000 }),
    ]);
    // Chrome exposes viewer HTML via response.body(). Read the actual PDF in
    // the source tab using its browser session, not Playwright's HTTP client.
    const result = await fetchPdf(page, url, retryDelayMs);
    if (result.status === 403) return { url, blocked: result.cfRay };
    if (!result.data) throw new Error(`PDF returned ${result.status}: ${url} (cf-ray: ${result.cfRay})`);
    const bytes = Buffer.from(result.data);
    requirePdf(bytes, url);
    return { url, bytes };
  } finally {
    stopTrace();
    await documentPage?.close();
  }
}

async function pdfText(bytes) {
  const parser = new PDFParse({ data: bytes });
  try {
    const result = await parser.getText();
    if (!result.text.trim()) throw new Error('PDF contains no text; OCR or manual review is required');
    return result.text;
  } finally {
    await parser.destroy();
  }
}

export async function collect(root, today = vancouverToday(), suppliedPage, { pdfRetryDelayMs = 10000 } = {}) {
  const window = dateWindow(today);
  await mkdir(path.join(root, 'sources'), { recursive: true });
  await mkdir(path.join(root, 'vancoouver'), { recursive: true });
  await validateArchive(root, { complete: false });
  const browser = suppliedPage ? null : await chromium.launch({
    // Cloudflare blocks headless Chromium, so a visible window is the default.
    headless: process.env.HEADLESS === '1',
    channel: process.env.PLAYWRIGHT_CHANNEL || undefined,
  });
  const pending = [];
  const unavailable = [];
  try {
    const page = suppliedPage ?? await (await browser.newContext()).newPage();
    const meetings = await discover(page, window);
    for (const meeting of meetings) {
      const directory = path.join(root, meeting.directory);
      await mkdir(directory, { recursive: true });
      const metadataFile = path.join(directory, 'sources.json');
      const metadata = await exists(metadataFile)
        ? JSON.parse(await readFile(metadataFile, 'utf8'))
        : { meetingUrl: meeting.url, documents: {} };
      if (metadata.meetingUrl !== meeting.url) throw new Error(`Meeting ID collision: ${directory}`);
      let meetingPageLoaded = false;
      // Keep both document types eligible on past meetings. This recovers
      // agendas first discovered after the meeting and retries late minutes.
      for (const kind of ['agenda', ...(meeting.date <= today ? ['minutes'] : [])]) {
        const pdf = path.join(directory, `${kind}.pdf`);
        const json = path.join(directory, `${kind}.json`);
        const source = `sources/${meeting.id}-${kind}.txt`;
        if (!await exists(pdf)) {
          if (!meetingPageLoaded) await checkedPage(page, meeting.url);
          meetingPageLoaded = true;
          const link = page.getByRole('link', {
            name: kind === 'minutes' ? /read the minutes/i : /download the agenda/i,
          }).first();
          if (await link.count() === 0) {
            unavailable.push({ meeting: meeting.url, kind, reason: 'Link not yet published' });
            continue;
          }
          const downloaded = await clickPdf(page, link, pdfRetryDelayMs);
          if (downloaded.blocked !== undefined) {
            // No PDF is saved, so the next run requests it again.
            unavailable.push({
              meeting: meeting.url, kind, reason: `Cloudflare returned 403 three times (cf-ray: ${downloaded.blocked})`,
            });
            continue;
          }
          await writeFile(pdf, downloaded.bytes, { flag: 'wx' });
          metadata.documents[kind] = {
            url: downloaded.url, sha256: digest(downloaded.bytes), downloadedOn: today,
          };
          await writeFile(metadataFile, `${JSON.stringify(metadata, null, 2)}\n`);
        }
        if (!await exists(json)) {
          const bytes = await readFile(pdf);
          requirePdf(bytes, pdf);
          let text = await pdfText(bytes);
          if (kind === 'agenda') {
            if (!meetingPageLoaded) await checkedPage(page, meeting.url);
            meetingPageLoaded = true;
            const links = await page.locator('a[href]').evaluateAll(elements => elements.map(a => ({
              text: a.textContent.trim(), url: a.href,
            })));
            text = `${await page.locator('body').innerText()}\n\nLINKS\n${JSON.stringify(links)}\n\nPDF TEXT\n${text}`;
          }
          await writeFile(path.join(root, source), text);
          pending.push({ kind, source, output: `${meeting.directory}/${kind}.json` });
        }
      }
    }
    // The extractor and validator read pending; the reporter also reads window.
    const manifest = { window, pending, unavailable };
    await writeFile(path.join(root, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    console.log(JSON.stringify({ meetings: meetings.length, pending: pending.length, unavailable }, null, 2));
    return manifest;
  } finally {
    await browser?.close();
  }
}

// Usage: collect.mjs [root] [YYYY-MM-DD]; the date overrides today's date.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = path.resolve(process.argv[2] ?? '.collection');
  await collect(root, process.argv[3]);
  if (process.env.GITHUB_OUTPUT) {
    // The agent's result upload requires at least one archive file.
    const hasDocuments = (await archiveFiles(path.join(root, 'vancoouver'))).length > 0;
    await appendFile(process.env.GITHUB_OUTPUT, `has_documents=${hasDocuments}\n`);
  }
}
