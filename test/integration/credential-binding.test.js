const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { mkdtemp, rm } = require('node:fs/promises');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
require('../../scripts/ts-require.js').installTypeScriptRequire();
const { createOpenAICompatibleAdapter } = require('../../src/adapters/openai-compatible.ts');
const {
  exportProtectedVault, importProtectedVault, openCredentialVault, rebindVaultCredential, setVaultCredential
} = require('../../src/auth/vault.ts');
const { createAuthProvider } = require('../../src/auth/provider.ts');
const { createMemoryTools } = require('../../src/memory/tools.ts');

async function endpoint(handler) {
  const server = createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port + '/v1';
  return {
    base, completion: base + '/chat/completions',
    close: () => new Promise(resolve => {
      server.closeAllConnections();
      server.close(resolve);
    })
  };
}

test('credential transport enforces exported bounds, redirects and explicit issuer-aware rebinds', async () => {
  const root = await mkdtemp(join(tmpdir(), 'paa-vault-binding-'));
  const firstRoot = join(root, 'issuer');
  const newRoot = join(root, 'import');
  const memoryRoot = join(root, 'memory');
  const passphrase = randomUUID();
  const transferable = randomUUID();
  const restricted = randomUUID();
  const seen = [];
  const answer = (name, request, response) => {
    seen.push({ name, auth: request.headers.authorization });
    request.resume();
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.end('data: {"choices":[{"delta":{"content":"fixture"},"finish_reason":"stop"}]}\n\n');
  };
  const second = await endpoint((request, response) => answer('new', request, response));
  let redirect = false;
  const first = await endpoint((request, response) => {
    if (!redirect) return answer('original', request, response);
    seen.push({ name: 'redirect', auth: request.headers.authorization });
    request.resume();
    response.writeHead(307, { Location: second.completion });
    response.end();
  });
  const put = (id, secret, issuer_destinations) => setVaultCredential(firstRoot, {
    id, secret, service: 'model-profile', purpose: 'model.chat', destination: first.completion, issuer_destinations
  }, passphrase);
  async function request(rootPath, target, credential, service = 'model-profile') {
    const vault = await openCredentialVault(rootPath, passphrase);
    const adapter = createOpenAICompatibleAdapter({
      provider_profiles: { [service]: { base_url: target.base, credential_id: credential,
        model_context_limits: { fixture: 8192 } } },
      resolve_credential: vault.resolve
    });
    const result = [];
    for await (const item of adapter.stream({
      messages: [{ role: 'user', content: 'synthetic prompt' }], tools: [], model: 'fixture', provider: service
    })) result.push(item);
    assert.ok(result.some(item => item.type === 'done'));
  }
  try {
    await put('movable', transferable);
    await put('issuer-locked', restricted, [first.completion]);
    await request(firstRoot, first, 'movable');
    assert.deepEqual(seen, [{ name: 'original', auth: 'Bearer ' + transferable }]);
    redirect = true;
    await assert.rejects(request(firstRoot, first, 'movable'));
    redirect = false;
    assert.deepEqual(seen.map(entry => entry.name), ['original', 'redirect']);
    await assert.rejects(request(firstRoot, second, 'movable'), /credential/i);
    await assert.rejects(request(firstRoot, first, 'movable', 'another-provider'), /credential/i);
    assert.equal(seen.length, 2);

    const encrypted = await exportProtectedVault(firstRoot);
    const archive = JSON.stringify(encrypted);
    assert.ok(!archive.includes(transferable) && !archive.includes(restricted) && !archive.includes(first.completion));
    await assert.rejects(importProtectedVault(newRoot, encrypted, 'incorrect-passphrase'), /unlock/);
    await importProtectedVault(newRoot, encrypted, passphrase);
    await request(newRoot, first, 'issuer-locked');
    assert.deepEqual(seen.at(-1), { name: 'original', auth: 'Bearer ' + restricted });
    await rebindVaultCredential(newRoot, 'movable', second.completion, passphrase);
    await assert.rejects(request(newRoot, first, 'movable'), /credential/i);
    await request(newRoot, second, 'movable');
    assert.deepEqual(seen.at(-1), { name: 'new', auth: 'Bearer ' + transferable });
    await assert.rejects(rebindVaultCredential(newRoot, 'issuer-locked', second.completion, passphrase), /credential/i);
    await assert.rejects(setVaultCredential(newRoot, {
      id: 'different-id', secret: restricted, service: 'model-profile', purpose: 'model.chat',
      destination: second.completion
    }, passphrase), /credential/i);
    await assert.rejects(request(newRoot, second, 'issuer-locked'), /credential/i);
    await request(newRoot, first, 'issuer-locked');
    assert.deepEqual(seen.at(-1), { name: 'original', auth: 'Bearer ' + restricted });

    const auth = await createAuthProvider({
      state_root: newRoot, owner_actor_id: 'local-owner',
      seed_actors: [{ actor_id: 'local-owner', token: randomUUID(), permissions: ['*'] }]
    });
    const memory = await createMemoryTools({ memory_root: memoryRoot });
    assert.deepEqual(await memory.list(), []);
    const ordinary = JSON.stringify([await auth.exportState(), await memory.export()]);
    assert.ok(!ordinary.includes(transferable) && !ordinary.includes(restricted));
  } finally {
    await Promise.all([first.close(), second.close()]);
    await rm(root, { recursive: true, force: true });
  }
});
