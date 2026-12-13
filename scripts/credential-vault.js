#!/usr/bin/env node
const { readFile } = require('node:fs/promises');
require('./ts-require.js').installTypeScriptRequire();
const { loadStarterRuntime } = require('./starter-runtime.js');
const { privateFile, resolvedLocation, contains } = require('./owner-token.js');
const { exportProtectedVault, importProtectedVault, importPortableVault, rebindVaultCredential, setVaultCredential } = require('../src/auth/vault.ts');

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
  } else if (action === 'import-portable' && args.length === 3 && args[2] === '--confirm') {
    const keyFile = process.env.PAA_SOURCE_VAULT_KEY_FILE;
    const keyValue = process.env.PAA_SOURCE_VAULT_KEY;
    if (Boolean(keyFile) === Boolean(keyValue)) throw new Error('Supply one separate source vault key.');
    if (keyFile && contains(resolvedLocation(memory_root), resolvedLocation(keyFile))) {
      throw new Error('Keep the source vault key outside Memory.');
    }
    const archive = JSON.parse(await readFile(args[0], 'utf8'));
    const mapping = JSON.parse(await readFile(args[1], 'utf8'));
    if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)) {
      throw new Error('Supply an object mapping source credential references to TypeScript service IDs.');
    }
    const key = keyFile ? privateFile(keyFile) : Buffer.from(keyValue, 'utf8');
    try {
      await importPortableVault(root, archive.protected_credentials ?? archive, key,
        new Map(Object.entries(mapping)), passphrase);
    } finally {
      key.fill(0);
    }
  } else {
    throw new Error('Usage: credential-vault.js set <id> <service> <destination> <purpose> | rebind <id> <destination> --confirm | export | import <file> | import-portable <file> <service-map.json> --confirm');
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
