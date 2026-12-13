#!/usr/bin/env node
require('./ts-require.js').installTypeScriptRequire();
const { clearInterruptedMemoryLock } = require('../src/memory/lock.ts');
const { createMemoryTools } = require('../src/memory/tools.ts');
const { PRODUCT_DEFAULTS_LOCK } = require('./product-defaults.js');

async function main() {
  const [root, confirm, ...extra] = process.argv.slice(2);
  if (!root || confirm !== '--confirm-stopped' || extra.length) {
    throw new Error('Stop all processes using this Memory root. Usage: node scripts/recover-memory.js <memory-root> --confirm-stopped');
  }
  await clearInterruptedMemoryLock(root, PRODUCT_DEFAULTS_LOCK);
  await clearInterruptedMemoryLock(root);
  await createMemoryTools({ memory_root: root });
  console.log('Memory recovery completed.');
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
