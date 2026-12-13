#!/usr/bin/env node
const { readFile } = require('node:fs/promises');
require('./ts-require.js').installTypeScriptRequire();
const { importMemoryData } = require('../src/memory/portable-memory.ts');

async function main() {
  const [archive, destination, ...extra] = process.argv.slice(2);
  if (!archive || !destination || extra.length) throw new Error('Usage: import-memory.js <export.json> <new-memory-directory>');
  const gaps = await importMemoryData(JSON.parse(await readFile(archive, 'utf8')), destination);
  console.log(JSON.stringify({ imported: true, destination, gaps }, null, 2));
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
