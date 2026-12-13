#!/usr/bin/env node
const fs = require('node:fs/promises');
const { dirname, join, resolve } = require('node:path');
require('./ts-require.js').installTypeScriptRequire();
const { fromPythonTemplate, toPythonTemplate } = require('../src/memory/python-template.ts');
const { parseMemoryJson, stringifyMemoryJson } = require('../src/types/json.ts');
const { importMemoryData } = require('../src/memory/portable-memory.ts');

async function readJson(file) {
  return parseMemoryJson(await fs.readFile(file, 'utf8'));
}

async function main() {
  const [action, filename, destination, continuity, ...extra] = process.argv.slice(2);
  if (!filename || !destination || extra.length) throw new Error(
    'Usage: transfer-python-memory.js export <TypeScript-export.json> <new-Python-root> | import <Python-export.json> <new-TypeScript-root> [continuity.json]'
  );
  const archive = await readJson(filename);
  if (action === 'export' && !continuity) {
    const projection = toPythonTemplate(archive);
    const target = resolve(destination);
    try {
      await fs.lstat(target);
      throw new Error('Export destination must be a new Python Memory directory.');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const stage = await fs.mkdtemp(join(dirname(target), '.paa-python-transfer-'));
    try {
      const write = (name, value) => fs.writeFile(join(stage, name), stringifyMemoryJson(value, 2) + '\n',
        { flag: 'wx', mode: 0o600 });
      await write('continuity.json', archive);
      await write('conversations.json', { conversations: projection.conversations });
      if (projection.preferences) await write('preferences.json', projection.preferences);
      await fs.rename(stage, target);
    } finally {
      await fs.rm(stage, { recursive: true, force: true });
    }
    console.log(JSON.stringify({ destination, unconverted_conversations: projection.unconverted,
      retained_in_continuity: ['other owner records', 'revision history', 'Auth state', 'protected credentials'] }));
  } else if (action === 'import') {
    const merged = fromPythonTemplate(archive, continuity ? await readJson(continuity) : undefined);
    const gaps = await importMemoryData(merged, destination);
    const unconverted = merged.unapplied_import.fields.python_unconverted ?? [];
    console.log(JSON.stringify({ destination, gaps,
      unconverted_conversations: unconverted.map(record => record?.id ?? null) }));
  } else {
    throw new Error('Unknown transfer operation.');
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
