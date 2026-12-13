#!/usr/bin/env node
const { readFile } = require('node:fs/promises');
require('./ts-require.js').installTypeScriptRequire();
const { loadStarterRuntime } = require('./starter-runtime.js');
const { exportProtectedVault, importProtectedVault, rebindVaultCredential, setVaultCredential } = require('../src/auth/vault.ts');

async function main() {
  const [action, ...args] = process.argv.slice(2);
  const { memory_root } = loadStarterRuntime();
  const root = process.env.PAA_AUTH_STATE_ROOT || `${memory_root}-auth`;
  const passphrase = process.env.PAA_VAULT_PASSPHRASE;
  if (action === 'set' && args.length === 4) {
    const [id, service, destination, purpose] = args;
    const issuerDestinations = process.env.PAA_VAULT_ISSUER_DESTINATIONS;
    await setVaultCredential(root, { id, service, destination, purpose, secret: process.env.PAA_VAULT_SECRET,
      issuer_destinations: issuerDestinations ? JSON.parse(issuerDestinations) : undefined }, passphrase);
  } else if (action === 'rebind' && args.length === 3 && args[2] === '--confirm') {
    await rebindVaultCredential(root, args[0], args[1], passphrase);
  } else if (action === 'export' && args.length === 0) {
    const value = await exportProtectedVault(root);
    if (!value) throw new Error('The protected credential vault has not been configured.');
    process.stdout.write(JSON.stringify(value) + '\n');
  } else if (action === 'import' && args.length === 1) {
    await importProtectedVault(root, JSON.parse(await readFile(args[0], 'utf8')), passphrase);
  } else {
    throw new Error('Usage: credential-vault.js set <id> <service> <destination> <purpose> | rebind <id> <destination> --confirm | export | import <file>');
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
