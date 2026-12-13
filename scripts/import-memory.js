#!/usr/bin/env node
const { readFile } = require('node:fs/promises');
require('./ts-require.js').installTypeScriptRequire();
const { parseMemoryJson } = require('../src/types/json.ts');
const { importMemoryData } = require('../src/memory/portable-memory.ts');

async function main() {
  const [archive, destination, flag, latest, ...extra] = process.argv.slice(2);
  if (!archive || !destination || extra.length || (flag && (flag !== '--latest-purge-ledger' || !latest))) {
    throw new Error('Usage: import-memory.js <export.json> <new-memory-directory> [--latest-purge-ledger <current-export.json>]');
  }
  const source = parseMemoryJson(await readFile(archive, 'utf8'));
  const ledger = latest ? parseMemoryJson(await readFile(latest, 'utf8')) : undefined;
  const gaps = await importMemoryData(source, destination, ledger);
  console.log(JSON.stringify({ imported: true, destination, gaps }, null, 2));
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
