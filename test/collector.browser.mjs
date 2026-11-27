import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { collect } from '../scripts/collect.mjs';
import { validateArchive } from '../scripts/validate.mjs';

test('collector filters dates, follows pagination and links, and skips saved PDFs', async t => {
  const browser = await chromium.launch({
    headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || undefined,
  });
  t.after(() => browser.close());
  const root = await mkdtemp(path.join(os.tmpdir(), 'council-browser-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const page = await browser.newPage();
  await page.setContent('<h1>Agenda PDF marker</h1><p>Agenda contents.</p>');
  const agendaPdf = await page.pdf();
  await page.setContent('<h1>Minutes PDF marker</h1><p>MOVED by Councillor A. SECONDED by Councillor B. CARRIED UNANIMOUSLY.</p>');
  const minutesPdf = await page.pdf();
  const urls = ['20261118/cfsc20261118ag.htm', '20261201/regu20261201ag.htm'];
  const requests = new Map();
  let minutesPublished = false;
  let councilClearance = false;
  await page.context().route('https://www.google-analytics.com/**', () => {});
  await page.context().route('https://**.vancouver.ca/**', async route => {
    const url = new URL(route.request().url());
    requests.set(url.pathname, (requests.get(url.pathname) ?? 0) + 1);
    if (url.hostname === 'council.vancouver.ca' && /cf_clearance=/.test(await route.request().headerValue('cookie') ?? '')) {
      councilClearance = true;
    }
    await page.context().addCookies([{ name: 'cf_clearance', value: 'x', domain: '.vancouver.ca', path: '/' }]);
    if (url.hostname === 'api.vancouver.ca') {
      await new Promise(resolve => setTimeout(resolve, 500));
      await route.fulfill({ contentType: 'application/json', body: '[]', headers: { 'access-control-allow-origin': '*' } });
    } else if (url.pathname.endsWith('/agenda.pdf')) {
      await route.fulfill({ contentType: 'application/pdf', body: agendaPdf });
    } else if (url.pathname.endsWith('/minutes.pdf')) {
      await route.fulfill({ contentType: 'application/pdf', body: minutesPdf });
    } else if (url.hostname === 'app.vancouver.ca') {
      await route.fulfill({ contentType: 'text/html', body: `
            <button>By date</button>
            <input id="searchDateRange-start-input-id">
            <input id="searchDateRange-end-input-id">
            <button onclick="load()">Display</button>
            <table><tbody></tbody></table>
            <button title="Go to the next page" aria-disabled="false" onclick="show(1)">Next</button>
            <script>
              const urls = ${JSON.stringify(urls)};
              function load() {
                fetch('https://www.google-analytics.com/g/collect', { method: 'POST' }).catch(() => {});
                fetch('https://api.vancouver.ca/App/CouncilMeetings/CouncilMeetings.API/api/CouncilMeetings?type=bydate')
                  .then(() => show(0));
              }
              function show(i) {
                if (document.querySelector('input').value !== '2026/11/13' ||
                    document.querySelectorAll('input')[1].value !== '2026/12/11') throw Error('Wrong window');
                document.querySelector('tbody').innerHTML = '<tr><td><a href="https://council.vancouver.ca/' + urls[i] + '">Agenda and Minutes</a></td></tr>';
                document.querySelector('[title]').setAttribute('aria-disabled', String(i === 1));
              }
            </script>` });
    } else {
      await route.fulfill({ contentType: 'text/html', body: `
            <h1>Agenda</h1><h3>1. Test motion</h3>
            <a href="documents/agenda.pdf">Download the agenda</a>
            ${minutesPublished ? '<a href="documents/minutes.pdf">Read the minutes</a>' : ''}` });
    }
  });
  const first = await collect(root, '2026-11-27', page);
  assert.equal(councilClearance, false);
  assert.equal(first.pending.length, 2);
  assert.deepEqual(first.unavailable.map(item => item.kind), ['minutes']);
  const pdfRequests = [...requests].filter(([url]) => url.endsWith('.pdf'));
  assert.ok(pdfRequests.length > 0);
  for (const item of first.pending) {
    const text = await readFile(path.join(root, item.source), 'utf8');
    assert.match(text, item.kind === 'agenda' ? /Agenda PDF marker/ : /Minutes PDF marker/);
    const data = item.kind === 'agenda'
      ? [{ number: '1', description: 'Test motion', motionUrl: null, withdrawn: false, registeredSpeakers: null }]
      : [{ description: 'Test motion', movedBy: 'Councillor A', secondedBy: 'Councillor B', passed: true,
        voting: { mode: 'unanimous', result: 'for' } }];
    await mkdir(path.dirname(path.join(root, item.output)), { recursive: true });
    await writeFile(path.join(root, item.output), JSON.stringify(data));
  }
  await validateArchive(root);
  const second = await collect(root, '2026-11-27', page);
  assert.equal(second.pending.length, 0);
  for (const [url, count] of pdfRequests) assert.equal(requests.get(url), count);
  const meetingPath = `/${urls[0]}`;
  const visitsBeforeRecovery = requests.get(meetingPath);
  await rm(path.join(root, first.pending[0].output));
  const recovered = await collect(root, '2026-11-27', page);
  assert.equal(recovered.pending.length, 1);
  assert.equal(requests.get(meetingPath), visitsBeforeRecovery + 1);
  for (const [url, count] of pdfRequests) assert.equal(requests.get(url), count);
  await writeFile(path.join(root, recovered.pending[0].output), JSON.stringify([
    { number: '1', description: 'Test motion', motionUrl: null, withdrawn: false, registeredSpeakers: null },
  ]));
  minutesPublished = true;
  const lateMinutes = await collect(root, '2026-11-27', page);
  assert.equal(lateMinutes.pending.length, 1);
  assert.equal(lateMinutes.pending[0].kind, 'minutes');
  assert.deepEqual(lateMinutes.unavailable, []);
  assert.match(await readFile(path.join(root, lateMinutes.pending[0].source), 'utf8'), /CARRIED UNANIMOUSLY/);
  const sources = JSON.parse(await readFile(path.join(root, path.dirname(lateMinutes.pending[0].output), 'sources.json'), 'utf8'));
  assert.match(sources.documents.agenda.url, /\/agenda\.pdf$/);
  assert.match(sources.documents.minutes.url, /\/minutes\.pdf$/);
});

test('collector visits and processes every meeting in the date window', async t => {
  const browser = await chromium.launch({
    headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || undefined,
  });
  t.after(() => browser.close());
  const root = await mkdtemp(path.join(os.tmpdir(), 'council-limit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const page = await browser.newPage();
  await page.setContent('<p>Agenda contents.</p>');
  const agendaPdf = await page.pdf();
  const urls = ['20261114/regu20261114ag.htm', '20261118/cfsc20261118ag.htm', '20261127/regu20261127ag.htm',
    '20261201/regu20261201ag.htm', '20261208/regu20261208ag.htm'].map(url => `https://council.vancouver.ca/${url}`);
  const visited = [];
  // The first meeting's PDF succeeds on the third fetch; the second's never does.
  const fetches = new Map();
  const blockedFetches = { '/20261114/documents/agenda.pdf': 2, '/20261118/documents/agenda.pdf': Infinity };
  // The third meeting page passes a challenge on reload; the fifth stays blocked.
  const challenges = { [urls[2]]: 1, [urls[4]]: Infinity };
  await page.context().route('https://**.vancouver.ca/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('.pdf')) {
      const isFetch = route.request().resourceType() === 'fetch';
      const count = (fetches.get(url.pathname) ?? 0) + (isFetch ? 1 : 0);
      fetches.set(url.pathname, count);
      if (isFetch && count <= (blockedFetches[url.pathname] ?? 0)) {
        await route.fulfill({ status: 403, headers: { 'cf-ray': `ray-${count}` }, body: 'Forbidden' });
      } else {
        await route.fulfill({ contentType: 'application/pdf', body: agendaPdf });
      }
    } else if (url.hostname === 'app.vancouver.ca') {
      await route.fulfill({ contentType: 'text/html', body: `
            <button>By date</button>
            <input id="searchDateRange-start-input-id">
            <input id="searchDateRange-end-input-id">
            <button>Display</button>
            <table><tbody>${urls.map(href => `<tr><td><a href="${href}">Agenda and Minutes</a></td></tr>`).join('')}</tbody></table>
            <button title="Go to the next page" aria-disabled="true">Next</button>` });
    } else {
      visited.push(url.href);
      const visits = visited.filter(href => href === url.href).length;
      if (visits <= (challenges[url.href] ?? 0)) {
        await route.fulfill({ status: 403, contentType: 'text/html', headers: { 'cf-ray': `page-${visits}` }, body: `
            <title>Just a moment...</title>
            <script>${challenges[url.href] === Infinity ? '' : 'setTimeout(() => location.reload(), 50)'}</script>` });
      } else {
        await route.fulfill({ contentType: 'text/html', body: '<a href="documents/agenda.pdf">Download the agenda</a>' });
      }
    }
  });
  const options = { retryDelayMs: 10, challengeTimeoutMs: 500 };
  const first = await collect(root, '2026-11-27', page, options);
  assert.deepEqual([...new Set(visited)], urls);
  assert.equal(visited.filter(href => href === urls[2]).length, 2);
  assert.equal(visited.filter(href => href === urls[4]).length, 3);
  assert.deepEqual(first.pending.map(item => item.source),
    urls.filter(url => !/20261118|20261208/.test(url)).map(url => `sources/${url.match(/\/([^/]+)ag\.htm$/)[1]}-agenda.txt`));
  assert.equal(fetches.get('/20261114/documents/agenda.pdf'), 3);
  assert.equal(fetches.get('/20261118/documents/agenda.pdf'), 3);
  assert.deepEqual(first.unavailable.filter(item => item.kind === 'agenda'), [{
    meeting: urls[1], kind: 'agenda', reason: 'Cloudflare returned 403 three times (cf-ray: ray-3)',
  }, {
    meeting: urls[4], kind: 'agenda', reason: 'Cloudflare returned 403 three times (cf-ray: page-3)',
  }]);
  blockedFetches['/20261118/documents/agenda.pdf'] = 0;
  challenges[urls[4]] = 0;
  const retried = await collect(root, '2026-11-27', page, options);
  // Earlier PDFs are not downloaded again; their JSON output is still pending.
  assert.deepEqual(retried.pending.map(item => item.source),
    urls.map(url => `sources/${url.match(/\/([^/]+)ag\.htm$/)[1]}-agenda.txt`));
  assert.equal(fetches.get('/20261114/documents/agenda.pdf'), 3);
  assert.equal(fetches.get('/20261118/documents/agenda.pdf'), 4);
  assert.deepEqual(retried.unavailable.filter(item => item.kind === 'agenda'), []);
  assert.equal('deferred' in first, false);
});

test('collector fails on HTTP errors and Cloudflare challenge pages', async t => {
  const browser = await chromium.launch({
    headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || undefined,
  });
  t.after(() => browser.close());
  for (const response of [
    { status: 403, title: 'Forbidden', expected: /returned 403 three times/ },
    { status: 200, title: 'Just a moment...', expected: /Cloudflare blocked/ },
  ]) {
    const context = await browser.newContext();
    const page = await context.newPage();
    await context.route('https://app.vancouver.ca/**', route => route.fulfill({
      status: response.status,
      contentType: 'text/html',
      body: `<title>${response.title}</title>`,
    }));
    const root = await mkdtemp(path.join(os.tmpdir(), 'council-blocked-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    await assert.rejects(collect(root, '2026-11-27', page, { retryDelayMs: 10, challengeTimeoutMs: 100 }),
      response.expected);
    await context.close();
  }
});
