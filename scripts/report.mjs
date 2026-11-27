import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Keep headroom below GitHub's 65,536-character issue and comment limit.
const bodyLimit = 60000;

// Council text is untrusted. Escape HTML, table syntax, and mentions.
function cell(value) {
  if (value === null || value === undefined) return '—';
  return String(value)
    .replace(/\s+/g, ' ').trim()
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/\|/g, '&#124;').replace(/@/g, '&#64;') || '—';
}

function votingSummary(voting) {
  if (voting.mode === 'unanimous') return `Unanimous (${voting.result})`;
  if (voting.mode === 'not-recorded') return `Not recorded: ${voting.reason}`;
  const groups = new Map();
  for (const { person, vote } of voting.votes) groups.set(vote, [...groups.get(vote) ?? [], person]);
  return [...groups].map(([vote, people]) => `${vote}: ${people.join(', ')}`).join('; ');
}

function tableLines(headers, rows) {
  return [
    `| ${headers.join(' | ')} |`,
    `|${headers.map(() => '---').join('|')}|`,
    ...rows.map(row => `| ${row.map(cell).join(' | ')} |`),
  ];
}

function table(headers, rows) {
  return tableLines(headers, rows).join('\n');
}

function documentTableData(kind, items) {
  if (items.length === 0) {
    return { text: `_No ${kind === 'agenda' ? 'agenda items' : 'recorded votes'}._` };
  }
  if (kind === 'agenda') {
    return {
      headers: ['#', 'Description', 'Motion', 'Withdrawn', 'Registered speakers'],
      rows: items.map(item => [
        item.number, item.description, item.motionUrl, item.withdrawn ? 'Yes' : 'No', item.registeredSpeakers,
      ]),
    };
  }
  const result = passed => (passed === null ? null : passed ? 'Passed' : 'Failed');
  return {
    headers: ['#', 'Vote', 'Moved by', 'Seconded by', 'Result', 'Voting'],
    rows: items.map((item, index) => [
      index + 1, item.description, item.movedBy, item.secondedBy, result(item.passed), votingSummary(item.voting),
    ]),
  };
}

export function documentTable(kind, items) {
  const data = documentTableData(kind, items);
  return data.text ?? table(data.headers, data.rows);
}

// Split one table into parts that each fit the limit. Each part repeats the
// title, source and table header, so no rows are dropped.
function sectionParts(title, source, data, limit = bodyLimit) {
  if (data.text !== undefined) {
    const part = `${title}\n\n${source}\n\n${data.text}`;
    if (part.length > limit) throw new Error(`Section exceeds the GitHub body limit: ${title}`);
    return [part];
  }
  const render = (part, index) => `${title}${index === 0 ? '' : ' (continued)'}\n\n${source}\n\n`
    + table(data.headers, part);
  const parts = [[]];
  for (const row of data.rows) {
    const current = parts.at(-1);
    if (current.length > 0 && render([...current, row], parts.length - 1).length > limit) parts.push([row]);
    else current.push(row);
    if (render(parts.at(-1), parts.length - 1).length > limit) {
      throw new Error(`A table row exceeds the GitHub body limit: ${title}`);
    }
  }
  return parts.map(render);
}

export async function report(original, results, pullRequest, limit = bodyLimit, runId) {
  const manifest = JSON.parse(await readFile(path.join(original, 'manifest.json'), 'utf8'));
  const header = [
    `New Vancouver council records collected on ${manifest.window.today}.`,
    `Pull request: ${pullRequest}`,
  ].join('\n\n');
  const parts = [];
  const summaries = new Map();
  for (const { kind, output } of manifest.pending) {
    const directory = path.dirname(output);
    const items = JSON.parse(await readFile(path.join(results, output), 'utf8'));
    const sources = JSON.parse(await readFile(path.join(results, directory, 'sources.json'), 'utf8'));
    const [, date, meeting] = directory.split('/');
    const title = `### ${date} ${meeting}: ${kind === 'agenda' ? 'Agenda' : 'Minutes'}`;
    const source = `Source: ${sources.documents[kind].url}`;
    const sections = sectionParts(title, source, documentTableData(kind, items), limit - 100);
    parts.push(...sections);
    summaries.set(directory, [...summaries.get(directory) ?? [], ...sections]);
  }
  // Fill the issue body first. Parts that do not fit go, in order, into
  // comments on the same issue.
  const bodies = [header];
  for (const part of parts) {
    const next = `${bodies.at(-1)}\n\n${part}`;
    if (next.length <= limit) bodies[bodies.length - 1] = next;
    else bodies.push(part);
  }
  const [body, ...partsForComments] = bodies;
  const comments = partsForComments.map((comment, index) =>
    `<!-- vancouver-report:${manifest.window.today}:part-${index + 1} -->\n\n${comment}`);
  for (const [directory, sections] of summaries) {
    const file = path.join(results, directory, 'summary.md');
    let summary = '';
    try {
      summary = await readFile(file, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    for (const section of sections) {
      if (!summary.includes(section)) summary = [summary.trimEnd(), section].filter(Boolean).join('\n\n');
    }
    await writeFile(file, `${summary.trimEnd()}\n`);
  }
  const runSuffix = runId ? ` (run ${runId})` : '';
  return { title: `Vancouver council records: ${manifest.window.today}${runSuffix}`, body, comments };
}

// Usage: report.mjs <original> <results> <pull-request> <output> [run-id].
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [original, results, pullRequest, output, runId] = process.argv.slice(2);
  const { title, body, comments } = await report(path.resolve(original), path.resolve(results), pullRequest, bodyLimit, runId);
  await mkdir(output, { recursive: true });
  await writeFile(path.join(output, 'body.md'), body);
  // Padding keeps the workflow's comment-file glob in numeric order.
  for (const [index, comment] of comments.entries()) {
    await writeFile(path.join(output, `comment-${String(index + 1).padStart(3, '0')}.md`), comment);
  }
  console.log(title);
}
