#!/usr/bin/env node
const { randomUUID } = require('node:crypto');
require('./ts-require.js').installTypeScriptRequire();
const { resetOwnerLogin } = require('../src/auth/provider.ts');
const { openAuditStore } = require('../src/auth/audit.ts');
const { emitAuditLog, withAuditContext } = require('../src/types/audit.ts');
const { loadStarterRuntime } = require('./starter-runtime.js');
const { ownerToken, resolvedLocation, contains } = require('./owner-token.js');

async function main() {
  const { memory_root } = loadStarterRuntime();
  const root = process.env.PAA_AUTH_STATE_ROOT || `${memory_root}-auth`;
  if (process.env.PAA_OWNER_TOKEN_FILE &&
      contains(resolvedLocation(memory_root), resolvedLocation(process.env.PAA_OWNER_TOKEN_FILE))) {
    throw new Error('Keep private credential files outside Memory.');
  }
  const token = ownerToken();
  const audit = await openAuditStore(root);
  await withAuditContext({ actor_id: 'local-owner', correlation_id: randomUUID(), write: audit.write }, async () => {
    emitAuditLog({ category: 'identity', action: 'login_reset_requested', outcome: 'success' });
    await resetOwnerLogin(root, 'local-owner', token);
    emitAuditLog({ category: 'identity', action: 'login_reset', outcome: 'success' });
  });
  console.log('Owner login recovered. Start the Gateway with the replacement token.');
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
