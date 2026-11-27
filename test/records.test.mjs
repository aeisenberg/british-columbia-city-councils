import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile, cp, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { dateWindow, meetingFromLink, councilUrl, digest, requirePdf } from '../scripts/domain.mjs';
import { validateArchive, validateItems, validateResults } from '../scripts/validate.mjs';
import { documentTable, report } from '../scripts/report.mjs';

test('date window includes both boundaries across month and year changes', () => {
  const window = dateWindow('2027-01-03');
  assert.deepEqual(window, { today: '2027-01-03', start: '2026-12-20', end: '2027-01-17' });
  for (const date of ['20261220', '20270117']) {
    assert.ok(meetingFromLink(`https://council.vancouver.ca/${date}/regu${date}ag.htm`, window));
  }
  assert.equal(meetingFromLink('https://council.vancouver.ca/20261219/regu20261219ag.htm', window), null);
  assert.throws(() => dateWindow('2026-02-30'), /Invalid date/);
});

test('meeting IDs avoid collisions and council URLs reject foreign origins', () => {
  const window = dateWindow('2026-11-27');
  const regular = meetingFromLink('https://council.vancouver.ca/20261118/regu20261118ag.htm', window);
  const committee = meetingFromLink('https://council.vancouver.ca/20261118/cfsc20261118ag.htm', window);
  assert.equal(regular.directory, 'vancouver/2026-11-18/regu20261118');
  assert.notEqual(regular.directory, committee.directory);
  assert.throws(() => councilUrl('https://council.vancouver.ca.example.com/file'), /Unsupported/);
  assert.throws(() => councilUrl('http://council.vancouver.ca/file'), /Unsupported/);
  assert.throws(() => councilUrl('https://user@council.vancouver.ca/file'), /Unsupported/);
});

test('agenda schema preserves unknown counts and withdrawn motions', () => {
  const item = { number: '2', description: 'Motion withdrawn', motionUrl: null, withdrawn: true, registeredSpeakers: null };
  validateItems('agenda', [item, { ...item, registeredSpeakers: 0 }]);
  assert.throws(() => validateItems('agenda', [{ ...item, registeredSpeakers: -1 }]));
  assert.throws(() => validateItems('agenda', [{ ...item, motionUrl: 'javascript:alert(1)' }]));
  assert.throws(() => validateItems('agenda', [{ ...item, extra: true }]));
});

test('minutes schema distinguishes unanimous, individual and unreported votes', () => {
  const item = { description: 'Amendment A', movedBy: 'Councillor A', secondedBy: null, passed: true };
  validateItems('minutes', [
    { ...item, voting: { mode: 'unanimous', result: 'for' } },
    { ...item, voting: { mode: 'individual', votes: [
      { person: 'Councillor A', vote: 'for' }, { person: 'Councillor B', vote: 'recused' },
    ] } },
    { ...item, voting: { mode: 'not-recorded', reason: 'Only CARRIED was recorded' } },
  ]);
  assert.throws(() => validateItems('minutes', [{ ...item, passed: false, voting: { mode: 'unanimous', result: 'for' } }]), /conflicts/);
  assert.throws(() => validateItems('minutes', [{ ...item, voting: { mode: 'individual', votes: [] } }]));
  assert.throws(() => validateItems('minutes', [{ ...item, voting: { mode: 'individual', votes: [
    { person: 'Councillor A', vote: 'for' }, { person: 'councillor a', vote: 'against' },
  ] } }]), /Duplicate voter/);
});

async function fixture(root, includeJson = true) {
  const directory = 'vancouver/2026-11-18/cfsc20261118';
  await mkdir(path.join(root, directory), { recursive: true });
  const pdf = Buffer.from('%PDF-1.4\nTest PDF fixture');
  await writeFile(path.join(root, directory, 'agenda.pdf'), pdf);
  await writeFile(path.join(root, directory, 'sources.json'), JSON.stringify({
    meetingUrl: 'https://council.vancouver.ca/20261118/cfsc20261118ag.htm',
    documents: { agenda: {
      url: 'https://council.vancouver.ca/20261118/documents/agenda.pdf',
      downloadedOn: '2026-11-27', sha256: digest(pdf),
    } },
  }));
  const output = `${directory}/agenda.json`;
  const items = [{ number: '1', description: 'Test motion', motionUrl: null, withdrawn: false, registeredSpeakers: null }];
  if (includeJson) await writeFile(path.join(root, output), JSON.stringify(items));
  await writeFile(path.join(root, 'manifest.json'), JSON.stringify({
    window: { today: '2026-11-27' },
    pending: includeJson ? [] : [{ kind: 'agenda', output }],
  }));
  return { directory, output, items };
}

test('archive validation rejects incomplete pairs, changed PDFs, and symlinks', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'council-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { directory } = await fixture(root);
  await validateArchive(root);
  await writeFile(path.join(root, directory, 'agenda.pdf'), '%PDF-1.4\nchanged');
  await assert.rejects(validateArchive(root), /checksum/);
  await fixture(root);
  await rm(path.join(root, directory, 'agenda.json'));
  await assert.rejects(validateArchive(root), /Missing agenda JSON/);
  await fixture(root);
  await symlink(path.join(root, directory, 'agenda.json'), path.join(root, directory, 'other.json'));
  await assert.rejects(validateArchive(root), /Symlink/);
  assert.throws(() => requirePdf(Buffer.from('<html>blocked</html>'), 'test'), /Not a PDF/);
});

test('sources schema rejects malformed provenance', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'council-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { directory } = await fixture(root);
  const file = path.join(root, directory, 'sources.json');
  const sources = JSON.parse(await readFile(file, 'utf8'));
  const document = sources.documents.agenda;
  for (const invalid of [
    { ...sources, extra: true },
    { ...sources, meetingUrl: 'https://example.com/20261118/cfsc20261118ag.htm' },
    { ...sources, documents: { agenda: { ...document, downloadedOn: '2026-02-30' } } },
    { ...sources, documents: { agenda: { ...document, sha256: 'ABC' } } },
    { ...sources, documents: { report: document } },
  ]) {
    await writeFile(file, JSON.stringify(invalid));
    await assert.rejects(validateArchive(root), /sources\.json/);
  }
});

test('publication accepts only expected new JSON and keeps original bytes', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'council-results-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const original = path.join(root, 'original');
  const results = path.join(root, 'results');
  const { output, items, directory } = await fixture(original, false);
  await cp(path.join(original, 'vancouver'), path.join(results, 'vancouver'), { recursive: true });
  await assert.rejects(validateResults(original, results), /Missing extracted/);
  await writeFile(path.join(results, output), JSON.stringify(items));
  await validateResults(original, results);
  const unexpected = path.join(results, directory, 'unexpected.json');
  await writeFile(unexpected, '[]');
  await assert.rejects(validateResults(original, results), /Unexpected new file/);
  await rm(unexpected);
  await rm(path.join(results, directory, 'agenda.pdf'));
  await assert.rejects(validateResults(original, results), /Existing file was removed/);
  await cp(path.join(original, 'vancouver'), path.join(results, 'vancouver'), { recursive: true, force: true });
  await writeFile(path.join(results, directory, 'sources.json'), '{}');
  await assert.rejects(validateResults(original, results), /was changed/);
});

test('report renders one escaped table per new document', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'council-report-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { output } = await fixture(root, false);
  await writeFile(path.join(root, output), JSON.stringify([
    { number: '1', description: 'Fees | <b>@team</b>', motionUrl: null, withdrawn: true, registeredSpeakers: 3 },
  ]));
  const { title, body } = await report(root, root, 'https://github.com/o/r/pull/1');
  assert.equal(title, 'Vancouver council records: 2026-11-27');
  assert.equal((await report(root, root, 'https://github.com/o/r/pull/1', 60000, '123')).title,
    'Vancouver council records: 2026-11-27 (run 123)');
  assert.match(body, /### 2026-11-18 cfsc20261118: Agenda/);
  assert.match(body, /\| 1 \| Fees &#124; &lt;b&gt;&#64;team&lt;\/b&gt; \| — \| Yes \| 3 \|/);
  const summaryFile = path.join(root, 'vancouver/2026-11-18/cfsc20261118/summary.md');
  const section = body.slice(body.indexOf('### ')).trimEnd();
  assert.equal(await readFile(summaryFile, 'utf8'), `${section}\n`);
  await report(root, root, 'https://github.com/o/r/pull/1');
  assert.equal(await readFile(summaryFile, 'utf8'), `${section}\n`);
  assert.match(documentTable('minutes', [{
    description: 'Motion', movedBy: 'A', secondedBy: null, passed: false,
    voting: { mode: 'individual', votes: [{ person: 'A', vote: 'for' }, { person: 'B', vote: 'against' }, { person: 'C', vote: 'against' }] },
  }]), /\| 1 \| Motion \| A \| — \| Failed \| for: A; against: B, C \|/);
});

test('report appends later meeting sections to summaries without duplicates', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'council-report-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { directory } = await fixture(root, false);
  await writeFile(path.join(root, directory, 'agenda.json'), JSON.stringify([
    { number: '1', description: 'Agenda item', motionUrl: null, withdrawn: false, registeredSpeakers: null },
  ]));
  const summaryFile = path.join(root, directory, 'summary.md');
  const agendaReport = await report(root, root, 'https://github.com/o/r/pull/1');
  const agendaSection = agendaReport.body.slice(agendaReport.body.indexOf('### ')).trimEnd();
  assert.equal(await readFile(summaryFile, 'utf8'), `${agendaSection}\n`);

  const pdf = Buffer.from('%PDF-1.4\nMinutes fixture');
  await writeFile(path.join(root, directory, 'minutes.pdf'), pdf);
  await writeFile(path.join(root, directory, 'minutes.json'), JSON.stringify([{
    description: 'Minutes item', movedBy: 'Councillor A', secondedBy: null, passed: true,
    voting: { mode: 'unanimous', result: 'for' },
  }]));
  const sourcesFile = path.join(root, directory, 'sources.json');
  const sources = JSON.parse(await readFile(sourcesFile, 'utf8'));
  sources.documents.minutes = {
    url: 'https://council.vancouver.ca/20261118/documents/minutes.pdf',
    downloadedOn: '2026-11-27',
    sha256: digest(pdf),
  };
  await writeFile(sourcesFile, JSON.stringify(sources));
  const manifestFile = path.join(root, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
  manifest.pending = [{ kind: 'minutes', output: `${directory}/minutes.json` }];
  await writeFile(manifestFile, JSON.stringify(manifest));

  const minutesReport = await report(root, root, 'https://github.com/o/r/pull/1');
  const minutesSection = minutesReport.body.slice(minutesReport.body.indexOf('### ')).trimEnd();
  const expected = `${agendaSection}\n\n${minutesSection}\n`;
  assert.equal(await readFile(summaryFile, 'utf8'), expected);
  await report(root, root, 'https://github.com/o/r/pull/1');
  assert.equal(await readFile(summaryFile, 'utf8'), expected);
  await validateArchive(root);
});

test('report moves oversized tables into comments without dropping rows', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'council-report-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { output } = await fixture(root, false);
  const items = Array.from({ length: 40 }, (_, index) => ({
    number: String(index + 1), description: `Item ${index + 1} ${'x'.repeat(40)}`,
    motionUrl: null, withdrawn: false, registeredSpeakers: null,
  }));
  await writeFile(path.join(root, output), JSON.stringify(items));
  const limit = 1000;
  const { body, comments } = await report(root, root, 'https://github.com/o/r/pull/1', limit);
  assert.ok(comments.length > 1);
  for (const text of [body, ...comments]) assert.ok(text.length <= limit);
  for (const comment of comments) {
    assert.match(comment, /^<!-- vancouver-report:2026-11-27:part-\d+ -->/);
    assert.match(comment, /### 2026-11-18 cfsc20261118: Agenda/);
    assert.match(comment, /\| # \| Description \|/);
  }
  const all = [body, ...comments].join('\n');
  for (const item of items) assert.equal(all.split(`| ${item.number} | Item ${item.number} `).length - 1, 1);
});

test('archive publishes to one rolling pull request and rejects stale collections', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'council-git-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const remote = path.join(root, 'remote.git');
  const checkout = path.join(root, 'checkout');
  const bin = path.join(root, 'bin');
  const script = path.resolve('scripts/archive.sh');
  const prState = path.join(root, 'pr-url');
  await mkdir(bin);
  await writeFile(prState, '');
  await writeFile(path.join(bin, 'gh'), `#!/usr/bin/env bash
if [[ "$1 $2" == "pr list" ]]; then
  [[ "$#" -eq 12 && "$3" == "--head" && "$4" == "automation/vancouver-council" &&
    "$5" == "--base" && "$6" == "main" && "$7" == "--state" && "$8" == "open" &&
    "$9" == "--json" && "\${10}" == "url" && "\${11}" == "--jq" &&
    "\${12}" == '.[0].url // ""' ]] || exit 2
  cat "${prState}"
  exit
fi
if [[ "$1 $2" == "pr create" ]]; then
  [[ "$#" -eq 10 && "$3" == "--base" && "$4" == "main" &&
    "$5" == "--head" && "$6" == "automation/vancouver-council" &&
    "$7" == "--title" && "$8" == "Archive Vancouver council agendas and recorded votes" &&
    "$9" == "--body" && "\${10}" == *"Merge this pull request"* ]] || exit 2
  echo created >> "${root}/created"
  echo https://github.com/o/r/pull/1 | tee "${prState}"
  exit
fi
exit 1
`, { mode: 0o755 });
  execFileSync('git', ['init', '--quiet', '--bare', '--object-format=sha256', '--initial-branch=main', remote]);
  await mkdir(checkout);
  const git = (...args) => execFileSync('git', args, { cwd: checkout, stdio: 'pipe' }).toString().trim();
  git('init', '--quiet', '--object-format=sha256', '--initial-branch=main');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '--allow-empty', '-m', 'init');
  git('remote', 'add', 'origin', remote);
  git('push', '--quiet', 'origin', 'main');
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, DEFAULT_BRANCH: 'main' };
  const run = (...args) => execFileSync('bash', [script, ...args], { cwd: checkout, stdio: 'pipe', env }).toString();
  const first = path.join(root, 'first');
  run('restore', first);
  assert.equal((await readFile(path.join(first, 'archive-revision'), 'utf8')).split('\n')[0], 'main');
  await fixture(first);
  assert.match(run('publish', first, path.join(first, 'archive-revision')), /pull\/1/);
  git('fetch', '--quiet', 'origin', 'main', 'automation/vancouver-council');
  assert.throws(() => git('cat-file', '-e', 'origin/main:vancouver'));
  git('cat-file', '-e', 'origin/automation/vancouver-council:vancouver/2026-11-18/cfsc20261118/agenda.json');
  // While the pull request is open, restore reads its branch, not main.
  const second = path.join(root, 'second');
  run('restore', second);
  assert.equal((await readFile(path.join(second, 'archive-revision'), 'utf8')).split('\n')[0], 'automation/vancouver-council');
  await validateArchive(second);
  await writeFile(path.join(second, 'vancouver/2026-11-18/cfsc20261118/extra.json'), '[]');
  run('publish', second, path.join(second, 'archive-revision'));
  assert.equal((await readFile(path.join(root, 'created'), 'utf8')).trim(), 'created');
  assert.throws(() => run('publish', second, path.join(second, 'archive-revision')), /Archive changed/);

  const third = path.join(root, 'third');
  run('restore', third);
  const output = path.join(root, 'github-output');
  env.GITHUB_OUTPUT = output;
  run('publish', third, path.join(third, 'archive-revision'));
  assert.match(await readFile(output, 'utf8'), /changed=false/);
  delete env.GITHUB_OUTPUT;

  // Simulate merging the rolling branch, then closing its pull request.
  git('fetch', 'origin', 'automation/vancouver-council:refs/remotes/origin/automation/vancouver-council');
  // The isolated bare remote now exposes the merged archive as its default branch.
  git('push', '--force', 'origin', 'origin/automation/vancouver-council:main');
  git('fetch', 'origin', 'main');
  await writeFile(prState, '');
  const fourth = path.join(root, 'fourth');
  run('restore', fourth);
  assert.equal((await readFile(path.join(fourth, 'archive-revision'), 'utf8')).split('\n')[0], 'main');

  // An archive change on the default branch after restore makes this collection stale.
  git('fetch', 'origin', 'main');
  git('checkout', '-B', 'main', 'origin/main');
  await mkdir(path.join(checkout, 'vancouver/2026-11-19/default-change'), { recursive: true });
  await writeFile(path.join(checkout, 'vancouver/2026-11-19/default-change/marker'), 'new');
  git('add', 'vancouver/2026-11-19/default-change/marker');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'default archive change');
  git('push', 'origin', 'main');
  assert.throws(() => run('publish', fourth, path.join(fourth, 'archive-revision')), /Archive changed/);
});
