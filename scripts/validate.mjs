import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { councilUrl, digest, requireDate, requirePdf } from './domain.mjs';

const schemaDirectory = fileURLToPath(new URL('../schemas/', import.meta.url));
// The schemas use nullable type arrays, which strict mode otherwise rejects.
const ajv = new Ajv({ allErrors: true, strict: true, allowUnionTypes: true });
addFormats(ajv);
const validators = Object.fromEntries(await Promise.all(['agenda', 'minutes', 'sources'].map(async kind => [
  kind, ajv.compile(JSON.parse(await readFile(path.join(schemaDirectory, `${kind}.schema.json`), 'utf8'))),
])));

export function validateItems(kind, items) {
  const validate = validators[kind];
  if (!validate || !validate(items)) {
    throw new Error(`${kind}: ${ajv.errorsText(validate?.errors, { separator: '; ' })}`);
  }
  if (kind === 'minutes') {
    for (const item of items) {
      if (item.voting.mode === 'unanimous' &&
          item.passed !== (item.voting.result === 'for')) {
        throw new Error('Unanimous vote conflicts with passed');
      }
      if (item.voting.mode === 'individual') {
        const names = item.voting.votes.map(vote => vote.person.toLowerCase().trim());
        if (new Set(names).size !== names.length) throw new Error('Duplicate voter');
      }
    }
  }
}

export async function archiveFiles(root, relative = '') {
  const files = [];
  for (const entry of await readdir(path.join(root, relative), { withFileTypes: true })) {
    const name = path.posix.join(relative, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`Symlink is not allowed: ${name}`);
    if (entry.isDirectory()) files.push(...await archiveFiles(root, name));
    else if (entry.isFile()) files.push(name);
    else throw new Error(`Unsupported archive entry: ${name}`);
  }
  return files;
}

export async function validateArchive(root, { complete = true } = {}) {
  const files = (await archiveFiles(path.join(root, 'vancouver')))
    .map(file => `vancouver/${file}`);
  const directories = new Map();
  for (const file of files) {
    if (!/^vancouver\/\d{4}-\d{2}-\d{2}\/[a-z0-9_-]+\/(agenda\.pdf|minutes\.pdf|agenda\.json|minutes\.json|sources\.json|summary\.md)$/.test(file)) {
      throw new Error(`Unexpected archive path: ${file}`);
    }
    const directory = path.posix.dirname(file);
    requireDate(directory.split('/')[1]);
    if (!directories.has(directory)) directories.set(directory, new Set());
    directories.get(directory).add(path.posix.basename(file));
  }
  for (const [directory, names] of directories) {
    if (!names.has('sources.json')) throw new Error(`Missing sources.json: ${directory}`);
    const metadata = JSON.parse(await readFile(path.join(root, directory, 'sources.json'), 'utf8'));
    if (!validators.sources(metadata)) {
      throw new Error(`${directory}/sources.json: ${ajv.errorsText(validators.sources.errors, { separator: '; ' })}`);
    }
    councilUrl(metadata.meetingUrl);
    for (const kind of ['agenda', 'minutes']) {
      const hasPdf = names.has(`${kind}.pdf`);
      const hasJson = names.has(`${kind}.json`);
      if (complete && hasPdf && !hasJson) throw new Error(`Missing ${kind} JSON: ${directory}`);
      if (hasJson && !hasPdf) throw new Error(`Missing ${kind} PDF: ${directory}`);
      if (!hasPdf) continue;
      const record = metadata.documents?.[kind];
      if (!record) throw new Error(`Missing ${kind} provenance: ${directory}`);
      councilUrl(record.url);
      requireDate(record.downloadedOn);
      const bytes = await readFile(path.join(root, directory, `${kind}.pdf`));
      requirePdf(bytes, record.url);
      if (digest(bytes) !== record.sha256) throw new Error(`PDF checksum mismatch: ${directory}/${kind}`);
      if (hasJson) {
        validateItems(kind, JSON.parse(await readFile(path.join(root, directory, `${kind}.json`), 'utf8')));
      }
    }
  }
}

export async function validateResults(original, results) {
  const manifest = JSON.parse(await readFile(path.join(original, 'manifest.json'), 'utf8'));
  const allowed = new Set(manifest.pending.map(item => item.output));
  const before = new Set(await archiveFiles(path.join(original, 'vancouver')));
  const after = new Set(await archiveFiles(path.join(results, 'vancouver')));
  for (const file of before) {
    if (!after.has(file)) throw new Error(`Existing file was removed: ${file}`);
    if (!(await readFile(path.join(original, 'vancouver', file))).equals(
      await readFile(path.join(results, 'vancouver', file)))) {
      throw new Error(`Downloaded or existing file was changed: ${file}`);
    }
  }
  for (const file of after) {
    if (!before.has(file) && !allowed.has(`vancouver/${file}`)) {
      throw new Error(`Unexpected new file: ${file}`);
    }
  }
  for (const file of allowed) {
    if (!after.has(file.slice('vancouver/'.length))) throw new Error(`Missing extracted JSON: ${file}`);
  }
  await validateArchive(results);
}

// Usage: validate.mjs [root] [original]; original enables change validation.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [root = '.collection', original] = process.argv.slice(2);
  if (original) await validateResults(path.resolve(original), path.resolve(root));
  else await validateArchive(path.resolve(root));
  console.log('Archive JSON schemas, PDF checksums, and file pairs are valid.');
}
