const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const os = require('node:os');
const { execFileSync, fork, spawn } = require('node:child_process');
const { once } = require('node:events');
const { generateKeyPairSync, randomBytes, sign } = require('node:crypto');
const { test } = require('node:test');
require('../../scripts/ts-require.js').installTypeScriptRequire();
const { createMemoryTools } = require('../../src/memory/tools.ts');
const { exportMemoryData } = require('../../src/memory/export.ts');
const { importMemoryData } = require('../../src/memory/portable-memory.ts');

async function ephemeralPort() {
  const socket = net.createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  return port;
}

async function localGateway(memory, auth, token = randomBytes(24).toString('hex'), env = {}) {
  const port = await ephemeralPort();
  const address = 'http://127.0.0.1:' + port;
  const child = spawn(process.execPath, ['scripts/serve.js'], {
    env: { PATH: process.env.PATH, PAA_PORT: String(port), PAA_DEMO_API_KEY: token,
      RUNTIME_MEMORY_ROOT: memory, PAA_AUTH_STATE_ROOT: auth, RUNTIME_PROVIDER_ADAPTER: 'mock',
      RUNTIME_AUTH_MODE: 'enforced', ...env }, stdio: ['ignore', 'ignore', 'pipe']
  });
  let logs = '';
  child.stderr.on('data', chunk => { logs = (logs + chunk).slice(-1500); });
  async function stop() {
    if (child.exitCode === null && child.signalCode === null) { child.kill(); await once(child, 'exit'); }
  }
  try {
    for (let attempt = 0; ; attempt++) {
      try { if ((await fetch(address + '/health', { signal: AbortSignal.timeout(250) })).ok) break; } catch {}
      if (attempt > 60 || child.exitCode !== null) throw Error('Gateway did not start. ' + logs);
      await new Promise(resolve => setTimeout(resolve, 75));
    }
    return {
      stop, token, address,
      request(route, value, asOwner = true, method = value ? 'POST' : 'GET') {
        return fetch(address + route, { method,
          headers: { 'Content-Type': 'application/json', ...(asOwner ? { 'X-API-Key': token } : {}) },
          ...(value ? { body: JSON.stringify(value) } : {}), signal: AbortSignal.timeout(20000) });
      }
    };
  } catch (error) {
    await stop();
    throw error;
  }
}

test('a portable grant needs the source signature, original agent key and exact imported revision', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paa-grant-transfer-'));
  let source;
  let destination;
  const original = generateKeyPairSync('ed25519');
  const unrelated = generateKeyPairSync('ed25519');
  const proof = (challenge, pair = original) => sign(null, Buffer.from(challenge.message), pair.privateKey).toString('base64url');
  const ownerAction = (gateway, operation, fields) =>
    gateway.request('/owner/auth/grants/' + operation, { confirm: true, ...fields });
  async function makeConversation(gateway, text) {
    const response = await gateway.request('/conversations/messages', { content: [{ type: 'text', text }] });
    assert.equal(response.status, 200);
    assert.match(await response.text(), /event: done/);
    return 'conversations/' + response.headers.get('x-conversation-id');
  }
  try {
    source = await localGateway(path.join(root, 'source-memory'), path.join(root, 'source-auth'));
    const resource = await makeConversation(source, 'portable grant fixture');
    const unrelatedResource = await makeConversation(source, 'owner only fixture');
    const identity = { id: 'external-fixture', display_name: 'Outside Agent', type: 'external_agent',
      public_key: original.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url') };
    assert.equal((await ownerAction(source, 'issue', { path: resource,
      identity: { ...identity, type: 'human' }
    })).status, 400);
    assert.equal((await source.request('/owner/auth/grants/issue', { path: resource, identity })).status, 400);
    const issued = await ownerAction(source, 'issue', { path: resource, identity });
    assert.equal(issued.status, 201);
    const { envelope } = await issued.json();
    const unrelatedKey = unrelated.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');
    assert.equal((await ownerAction(source, 'issue', { path: resource,
      identity: { ...identity, public_key: unrelatedKey }
    })).status, 409);
    const service = await ownerAction(source, 'issue', { path: unrelatedResource, identity: {
      id: 'calendar-service', display_name: 'Calendar integration',
      type: 'service:calendar', public_key: unrelatedKey
    } });
    assert.equal(service.status, 201);
    assert.equal((await service.json()).envelope.identity.type, 'service:calendar');
    const trusted = (await (await source.request('/owner/auth/export')).json()).portable_grants.issuer_fingerprint;
    const originChallenge = await (await ownerAction(source, 'prepare', { envelope, issuer_fingerprint: trusted })).json();
    const activatedAtSource = await (await ownerAction(source, 'activate', {
      challenge_id: originChallenge.challenge_id, signature: proof(originChallenge)
    })).json();
    assert.equal(activatedAtSource.active, true);
    const sourceGrant = await (await source.request('/shared/memory/challenge', {
      grant_id: activatedAtSource.grant_id, path: resource
    }, false)).json();
    const oldProof = { challenge_id: sourceGrant.challenge_id, signature: proof(sourceGrant), path: resource };
    assert.equal((await source.request('/shared/memory/read', oldProof, false)).status, 200);

    const exported = await (await source.request('/owner/memory/export')).json();
    assert.equal(exported.auth.portable_grants.grants[0].id, activatedAtSource.grant_id);
    assert.ok(!JSON.stringify(exported).includes('signing_key'));
    const importedRoot = path.join(root, 'destination-memory');
    const gaps = await importMemoryData(exported, importedRoot);
    assert.ok(gaps.some(gap => gap.path === 'auth'));
    destination = await localGateway(importedRoot, path.join(root, 'destination-auth'));
    assert.equal((await destination.request('/shared/memory/read', oldProof, false)).status, 403);
    assert.equal((await destination.request('/shared/memory/challenge', {
      grant_id: activatedAtSource.grant_id, path: resource
    }, false)).status, 403);
    assert.match((await (await ownerAction(destination, 'prepare', {
      envelope, issuer_fingerprint: '0'.repeat(64)
    })).json()).reason, /trusted fingerprint/);
    assert.match((await (await ownerAction(destination, 'prepare', {
      envelope: { ...envelope, resource: { ...envelope.resource, path: unrelatedResource } }, issuer_fingerprint: trusted
    })).json()).reason, /signature/);
    const unsupported = { ...envelope, condition: { version: "future-condition" } };
    assert.match((await (await ownerAction(destination, 'prepare', {
      envelope: unsupported, issuer_fingerprint: trusted
    })).json()).reason, /unsupported/i);
    const pending = (await (await destination.request('/owner/auth/export')).json()).portable_grants.pending;
    assert.ok(pending.some(item => item.envelope.condition?.version === "future-condition"));
    const recordFile = path.join(importedRoot, 'records', encodeURIComponent(resource) + '.json');
    const bytes = await fs.readFile(recordFile, 'utf8');
    const changed = JSON.parse(bytes);
    changed.value.messages[0].content[0].text = 'unverified revision';
    await fs.writeFile(recordFile, JSON.stringify(changed));
    assert.match((await (await ownerAction(destination, 'prepare', {
      envelope, issuer_fingerprint: trusted
    })).json()).reason, /revision could not be verified/);
    await fs.writeFile(recordFile, bytes);
    const prepared = await (await ownerAction(destination, 'prepare', {
      envelope, issuer_fingerprint: trusted
    })).json();
    assert.ok(prepared.challenge_id);
    assert.equal((await ownerAction(destination, 'activate', {
      challenge_id: prepared.challenge_id, signature: proof(prepared, unrelated),
      actor_id: identity.id, display_name: identity.display_name
    })).status, 403);
    assert.equal((await ownerAction(destination, 'activate', {
      challenge_id: prepared.challenge_id, signature: proof(prepared)
    })).status, 200);

    async function freshRead() {
      return (await destination.request('/shared/memory/challenge', {
        grant_id: activatedAtSource.grant_id, path: resource
      }, false)).json();
    }
    let challenge = await freshRead();
    assert.equal((await destination.request('/shared/memory/read', {
      challenge_id: challenge.challenge_id, signature: proof(challenge), path: unrelatedResource
    }, false)).status, 403);
    challenge = await freshRead();
    const request = { challenge_id: challenge.challenge_id, signature: proof(challenge), path: resource };
    const authState = path.join(root, 'destination-auth', 'auth', 'state.json');
    await fs.rename(authState, authState + '.unavailable');
    try {
      assert.equal((await destination.request('/shared/memory/read', request, false)).status, 503);
    } finally {
      await fs.rename(authState + '.unavailable', authState);
    }
    const read = await destination.request('/shared/memory/read', request, false);
    assert.equal(read.status, 200);
    assert.match(await read.text(), /portable grant fixture/);
    assert.equal((await destination.request('/shared/memory/read', request, false)).status, 403);
    assert.equal((await destination.request('/owner/memory/export', undefined, false)).status, 401);
    assert.equal((await destination.request('/conversations', undefined, false)).status, 401);
    assert.equal((await destination.request('/owner/auth/grants/issue', {
      confirm: true, identity, path: unrelatedResource
    }, false)).status, 401);
    const audit = await (await destination.request('/owner/auth/export')).json();
    assert.ok(audit.audit_records.some(item => item.event === 'auth.shared_read' && item.actor_id === identity.id));

    await destination.stop();
    destination = await localGateway(importedRoot, path.join(root, 'destination-auth'), destination.token);
    challenge = await freshRead();
    assert.equal((await destination.request('/shared/memory/read', {
      challenge_id: challenge.challenge_id, signature: proof(challenge), path: resource
    }, false)).status, 200);
    challenge = await freshRead();
    assert.equal((await (await ownerAction(destination, 'remove-identity', { grant_id: activatedAtSource.grant_id })).json()).removed, true);
    assert.equal((await destination.request('/shared/memory/read', {
      challenge_id: challenge.challenge_id, signature: proof(challenge), path: resource
    }, false)).status, 403);
    assert.match((await (await ownerAction(destination, 'prepare', {
      envelope, issuer_fingerprint: trusted
    })).json()).reason, /identity was removed/);
  } finally {
    await destination?.stop();
    await source?.stop();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('reviewed portable policies grant only exact logical Memory reads to an independently verified key', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paa-reviewed-read-'));
  const memoryRoot = path.join(root, 'memory');
  const authRoot = path.join(root, 'auth');
  const target = 'notes/exact';
  const original = generateKeyPairSync('ed25519');
  const unrelated = generateKeyPairSync('ed25519');
  const publicKey = pair => pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');
  const proof = (challenge, pair = original) => ({ challenge_id: challenge.challenge_id,
    signature: sign(null, Buffer.from(challenge.message), pair.privateKey).toString('base64url') });
  let gateway;
  try {
    const memory = await createMemoryTools({ memory_root: memoryRoot, approvals: { decide: () => true } });
    const record = await memory.write(target, { text: 'original review fixture' });
    await memory.write('notes/other', { text: 'outside the granted path' });
    const identity = { id: 'reviewed-actor', type: 'service', display_name: 'Portable fixture',
      status: 'active', created: '2026-01-01T00:00:00Z' };
    const competing = { ...identity, id: 'other-actor' };
    const policy = { id: 'exact-policy', subject: identity.id, resource: `memory:/${target}`, action: 'read', effect: 'allow' };
    const competingPolicy = { ...policy, id: 'competing-policy', subject: competing.id };
    const archive = { identities: [identity, competing], policies: [policy, competingPolicy],
      audit: [{ id: 'large-audit', details: { value: 0 } }] };
    gateway = await localGateway(memoryRoot, authRoot);
    const owner = (action, fields) => gateway.request('/owner/auth/grants/' + action, { confirm: true, ...fields });
    const reviewed = { identity, policy, public_key: publicKey(original), source_revision: record.revision,
      confirm_identity_and_scope: identity.id };
    assert.equal((await owner('prepare-reviewed', reviewed)).status, 409);
    const large = JSON.stringify({ confirm: true, archive }).replace('"value":0', '"value":900719925474099312345');
    const imported = await fetch(gateway.address + '/owner/auth/portable/import', { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': gateway.token }, body: large });
    assert.equal(imported.status, 200);
    assert.match(await (await gateway.request('/owner/auth/portable')).text(), /900719925474099312345/);
    assert.equal((await owner('prepare-reviewed', { ...reviewed, policy: { ...policy, resource: 'memory:/notes/*' } })).status, 403);
    assert.equal((await owner('prepare-reviewed', { ...reviewed, source_revision: 'other-revision' })).status, 409);
    assert.equal((await owner('prepare-reviewed', { ...reviewed, identity: competing })).status, 403);
    const challenge = await (await owner('prepare-reviewed', reviewed)).json();
    assert.ok(challenge.challenge_id);
    assert.equal((await owner('activate', proof(challenge, unrelated))).status, 403);
    const active = await (await owner('activate', proof(challenge))).json();
    assert.ok(active.active);
    assert.equal((await owner('activate', proof(challenge))).status, 403);
    assert.equal((await owner('prepare-reviewed', { ...reviewed, public_key: publicKey(unrelated) })).status, 409);
    const readChallenge = (requested = target) => gateway.request('/shared/memory/challenge',
      { path: requested, grant_id: active.grant_id }, false);
    const read = (challenge, requested = target) => gateway.request('/shared/memory/read',
      { path: requested, ...proof(challenge) }, false);
    assert.equal((await readChallenge('notes/other')).status, 403);
    assert.equal((await read(await (await readChallenge()).json())).status, 200);
    await memory.edit(target, { text: 'edited record at the same path' });

    await gateway.stop();
    gateway = await localGateway(memoryRoot, authRoot, gateway.token);
    const readEdited = await read(await (await readChallenge()).json());
    assert.equal(readEdited.status, 200);
    assert.equal((await readEdited.json()).value.text, 'edited record at the same path');
    const pendingRead = await (await readChallenge()).json();
    assert.equal((await (await owner('remove-identity', { grant_id: active.grant_id })).json()).removed, true);
    assert.equal((await read(pendingRead)).status, 403);
    assert.equal((await readChallenge()).status, 403);
    const revokedArchive = await (await gateway.request('/owner/auth/portable')).json();
    assert.ok(revokedArchive.identities.some(row => row.id === identity.id && row.status === 'revoked'));
    assert.ok(!revokedArchive.unverified_imports.identities.some(row => row.id === identity.id));
    assert.ok(!revokedArchive.unverified_imports.policies.some(row => row.subject === identity.id));

    const deny = { ...competingPolicy, id: 'deny-parent', resource: 'memory:/notes/*', effect: 'deny' };
    assert.equal((await gateway.request('/owner/auth/portable/import', { confirm: true, archive: { policies: [deny] } })).status, 200);
    const current = await memory.read(target);
    assert.equal((await owner('prepare-reviewed', { identity: competing, policy: competingPolicy,
      public_key: publicKey(unrelated), source_revision: current.revision, confirm_identity_and_scope: competing.id })).status, 409);

    await gateway.stop();
    gateway = await localGateway(memoryRoot, path.join(root, 'fresh-auth'), gateway.token);
    for (const imported of [archive, revokedArchive]) {
      assert.equal((await gateway.request('/owner/auth/portable/import', { confirm: true, archive: imported })).status, 200);
    }
    assert.equal((await owner('prepare-reviewed', { ...reviewed, source_revision: current.revision })).status, 409);
    assert.equal((await readChallenge()).status, 403);
  } finally {
    await gateway?.stop();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('owner audit failures are visible and revocation cancels a live reply before it is saved', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paa-owner-test-'));
  const token = randomBytes(24).toString('hex');
  const auth = path.join(root, 'auth-state');
  const memory = path.join(root, 'memory');
  const fixture = http.createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.write('data: {"choices":[{"delta":{"content":"pending assistant fixture"}}]}\n\n');
    });
  }).listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  const port = await ephemeralPort();
  const child = spawn(process.execPath, ['scripts/serve.js'], {
    env: {
      PATH: process.env.PATH, PAA_DEMO_API_KEY: token, PAA_PORT: String(port),
      PAA_AUTH_STATE_ROOT: auth, RUNTIME_MEMORY_ROOT: memory, RUNTIME_AUTH_MODE: 'enforced',
      RUNTIME_PROVIDER_ADAPTER: 'openai-compatible', PAA_MODEL_ID: 'fixture-model', PAA_MODEL_CONTEXT_LIMIT: '8192',
      PAA_MODEL_API_KEY: 'non-secret-provider-fixture',
      PAA_MODEL_API_BASE_URL: 'http://127.0.0.1:' + fixture.address().port + '/v1'
    }, stdio: ['ignore', 'ignore', 'pipe']
  });
  let logs = '';
  child.stderr.on('data', chunk => { logs = (logs + chunk).slice(-1500); });
  const uri = 'http://127.0.0.1:' + port;
  const request = (route, body, method = body ? 'POST' : 'GET') => fetch(uri + route, {
    method, headers: { 'X-API-Key': token, 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(7000)
  });
  try {
    for (let attempt = 0; ; attempt++) {
      try { if ((await fetch(uri + '/health', { signal: AbortSignal.timeout(250) })).ok) break; } catch {}
      if (attempt > 60 || child.exitCode !== null) throw Error('Gateway did not start. ' + logs);
      await new Promise(resolve => setTimeout(resolve, 75));
    }
    const preference = await request('/owner/preferences', { model: 'fixture-model', active_provider_profile: 'local' }, 'PUT');
    assert.equal(preference.status, 200);
    const dump = await (await request('/owner/auth/export')).json();
    const record = dump.audit_records.find(item => item.event === 'memory.edit' && item.resource === 'preferences' && item.actor_id === 'local-owner');
    assert.ok(record.id && record.correlation_id && record.result === 'completed');
    assert.ok(!JSON.stringify(dump).includes(token));

    const sink = path.join(auth, 'auth', 'audit.jsonl');
    await fs.rename(sink, sink + '.fixture-save');
    await fs.mkdir(sink);
    const failed = await request('/conversations');
    assert.equal(failed.status, 503);
    assert.equal((await failed.json()).code, 'audit_unavailable');
    assert.ok((await exportMemoryData({ memory_root: memory })).entries.some(record => record.key === 'preferences'));
    await fs.rmdir(sink);
    await fs.rename(sink + '.fixture-save', sink);
    const recoveredAudit = await (await request('/owner/auth/export')).json();
    assert.equal(recoveredAudit.audit_records.filter(item => item.event === 'audit.unavailable').length, 1);

    const response = await request('/conversations/messages', { content: [{ type: 'text', text: 'saved user fixture' }] });
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let stream = '';
    while (!stream.includes('pending assistant fixture')) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false, stream);
      stream += decoder.decode(chunk.value);
    }
    const liveExport = await (await request('/owner/memory/export')).json();
    const exported = liveExport.conversations.find(record =>
      record.key === 'conversations/' + response.headers.get('x-conversation-id'));
    assert.deepEqual(exported.value.messages.map(message => message.role), ['user']);
    assert.ok(liveExport.history.some(record => record.key === exported.key));
    const revoked = await request('/owner/auth/revoke', { actor_id: 'local-owner', confirm: true });
    assert.equal(revoked.status, 200);
    assert.equal((await revoked.json()).revoked, true);
    for (let next = await reader.read(); !next.done; next = await reader.read()) stream += decoder.decode(next.value);
    assert.match(stream, /auth_error/);
    assert.doesNotMatch(stream, /event: done/);
    assert.equal((await request('/conversations')).status, 401);
    const key = 'conversations/' + response.headers.get('x-conversation-id');
    const saved = JSON.parse(await fs.readFile(path.join(memory, 'records', encodeURIComponent(key) + '.json'), 'utf8'));
    assert.deepEqual(saved.value.messages.map(message => message.role), ['user']);
    const audit = await fs.readFile(sink, 'utf8');
    assert.match(audit, /identity\.revoked/);
    assert.match(audit, /(?:gateway\.turn_cancelled|loop\.cancelled)/);
  } finally {
    fixture.closeAllConnections();
    fixture.close();
    if (child.exitCode === null) { child.kill(); await once(child, 'exit'); }
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('competing Memory processes reject stale commits before and after purge', { timeout: 15000 }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paa-memory-concurrent-'));
  const config = { memory_root: root, approvals: { mode: 'disabled' } };
  const childScript = `
    require('./scripts/ts-require.js').installTypeScriptRequire();
    const { createMemoryTools } = require('./src/memory/tools.ts');
    (async () => {
      const memory = await createMemoryTools({ memory_root: process.argv[1], approvals: {
        decide: () => new Promise(resolve => {
          process.once('message', () => resolve(true));
          process.send('waiting');
        })
      } });
      try {
        await memory.edit('fixture', { [process.argv[2]]: true });
        process.send('committed', () => process.disconnect());
      } catch (error) {
        process.send(error.error_code ?? error.message, () => process.disconnect());
      }
    })().catch(error => { console.error(error); process.exit(1); });
  `;
  const children = [];
  async function startEdit(field) {
    const child = fork('-e', [childScript, root, field], { silent: true });
    children.push(child);
    assert.equal((await once(child, 'message'))[0], 'waiting');
    return child;
  }
  async function release(child) {
    const outcome = once(child, 'message');
    child.send('resume');
    return (await outcome)[0];
  }
  try {
    const memory = await createMemoryTools(config);
    await memory.write('fixture', { original: true });
    const first = await startEdit('first');
    const stale = await startEdit('stale');
    assert.equal(await release(first), 'committed');
    assert.equal(await release(stale), 'memory_conflict');
    assert.deepEqual((await memory.read('fixture')).value, { original: true, first: true });
    assert.equal((await memory.history({ key: 'fixture' })).length, 2);

    const late = await startEdit('late');
    assert.equal(await memory.purge('fixture'), true);
    assert.equal(await release(late), 'memory_conflict');
    const reopened = await createMemoryTools(config);
    assert.equal(await reopened.read('fixture'), null);
    assert.deepEqual(await reopened.history({ key: 'fixture' }), []);
    assert.deepEqual((await reopened.export()).entries, []);
  } finally {
    await Promise.all(children.map(async child => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exit = once(child, 'exit');
      child.kill();
      await exit;
    }));
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('live Gateway discloses the provider and rejects truncated text and tool streams', { timeout: 20000 }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paa-stream-terminal-'));
  let gateway;
  let visits = 0;
  const pending = [];
  const provider = http.createServer((request, response) => {
    const chunks = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => {
      visits++;
      pending.push({ response, request: JSON.parse(Buffer.concat(chunks)) });
    });
  }).listen(0, '127.0.0.1');
  try {
    await once(provider, 'listening');
    const origin = `http://127.0.0.1:${provider.address().port}`;
    gateway = await localGateway(path.join(root, 'memory'), path.join(root, 'auth'), undefined, {
      RUNTIME_PROVIDER_ADAPTER: 'openai-compatible',
      PAA_DEFAULT_PROVIDER: 'direct',
      PAA_MODEL_PROFILES_JSON: JSON.stringify({
        direct: { base_url: origin + '/v1', model_context_limits: { fixture: 8192 } },
        proxy: { base_url: origin + '/v1', processing_location: 'remote', model_context_limits: { fixture: 8192 } }
      })
    });
    const preflight = await (await gateway.request('/owner/model-disclosure')).json();
    assert.deepEqual([preflight.model, preflight.provider, preflight.disclosure.location, preflight.disclosure.destination],
      ['fixture', 'direct', 'local', origin]);
    assert.match(preflight.disclosure.message, /current message, selected history, and any tool results/);
    assert.equal(visits, 0);

    for (const [model, active_provider_profile] of [['missing-model', 'direct'], ['fixture', 'missing-provider']]) {
      const updated = await gateway.request('/owner/preferences', { model, active_provider_profile }, true, 'PUT');
      assert.equal(updated.status, 200);
      const missing = await gateway.request('/conversations/messages', { content: [{ type: 'text', text: 'request fixture' }] });
      assert.equal(missing.status, 503);
      assert.equal((await missing.json()).code, 'model_unavailable');
      assert.equal(missing.headers.get('x-paa-model-location'), null);
      assert.equal((await gateway.request('/owner/model-disclosure')).status, 503);
    }
    await gateway.request('/owner/memory/purge', { path: 'preferences', confirm: true });
    const unchosen = await gateway.request('/conversations/messages', { content: [{ type: 'text', text: 'request fixture' }] });
    assert.equal(unchosen.status, 503);
    assert.equal((await unchosen.json()).code, 'model_unavailable');
    assert.equal(visits, 0);
    const selected = await gateway.request('/owner/preferences', { model: 'fixture', active_provider_profile: 'direct' }, true, 'PUT');
    assert.equal(selected.status, 200);

    async function stream(frames, location, providerName, { conversationId, text = 'request fixture', verifyRequest, disrupt } = {}) {
      const route = conversationId ? '/conversations/' + conversationId + '/messages' : '/conversations/messages';
      const response = await gateway.request(route, { content: [{ type: 'text', text }] });
      assert.equal(response.headers.get('x-paa-model-location'), location);
      assert.equal(response.headers.get('x-paa-model-destination'), origin);
      assert.match(response.headers.get('x-paa-model-disclosure'), /It sees the data sent to it/);
      for (let attempt = 0; pending.length === 0 && attempt < 40; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      const upstream = pending.shift();
      assert.ok(upstream, 'selected model was reached');
      const id = response.headers.get('x-conversation-id');
      verifyRequest?.(upstream.request);
      try {
        await disrupt?.();
        upstream.response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        upstream.response.end(frames);
        const body = await response.text();
        return { id, body };
      } finally {
        if (disrupt) await fs.rename(history + '.available', history);
      }
    }

    const history = path.join(root, 'memory', 'history', 'changes.jsonl');
    const detail = async id => (await gateway.request('/conversations/' + id)).json();
    async function failedTurn(run, code = 'provider_error') {
      assert.match(run.body, /event: error/);
      assert.doesNotMatch(run.body, /event: (done|tool-result)/);
      const { messages } = await detail(run.id);
      assert.deepEqual(messages[0].extensions['paa.turn'].status, 'failed');
      assert.equal(messages[0].extensions['paa.turn'].code, code);
      return messages;
    }

    const truncated = await stream('data: {"choices":[{"delta":{"content":"partial fixture"}}]}\n\n',
      'local', 'direct', { text: 'unfinished request fixture' });
    const partial = await failedTurn(truncated);
    assert.deepEqual(partial.map(message => message.role), ['user', 'assistant']);
    assert.equal(partial[1].content[0].text, 'partial fixture');
    const resumed = await stream('data: {"choices":[{"delta":{"content":"resumed fixture"}}]}\n\ndata: [DONE]\n\n',
      'local', 'direct', {
        conversationId: truncated.id, text: 'next request fixture',
        verifyRequest: request => assert.deepEqual(request.messages, [
          { role: 'user', content: [{ type: 'text', text: 'next request fixture' }] }
        ])
      });
    assert.match(resumed.body, /event: context_notice/);
    assert.match(resumed.body, /event: done/);
    assert.deepEqual((await detail(resumed.id)).messages.map(message => message.role), [
      'user', 'assistant', 'user', 'assistant'
    ]);
    const selection = await gateway.request('/owner/preferences',
      { model: 'fixture', active_provider_profile: 'proxy' }, true, 'PUT');
    assert.equal((await selection.json()).disclosure.location, 'remote');
    const unfinishedTool = await stream('data: {"choices":[{"delta":{"tool_calls":[{"id":"unfinished","function":{"name":"auth_whoami","arguments":"{}"}}]}}]}\n\n',
      'remote', 'proxy');
    const observedTool = await failedTurn(unfinishedTool);
    assert.equal(observedTool[1].content[0].id, 'unfinished');
    await failedTurn(await stream('data: {"error":{"code":"model_not_found"}}\n\ndata: [DONE]\n\n',
      'remote', 'proxy'), 'model_unavailable');
    const complete = await stream('data: {"choices":[{"delta":{"content":"completed fixture"}}]}\r\n\r\ndata: [DONE]\r\n\r\n',
      'remote', 'proxy');
    assert.match(complete.body, /event: done/);
    assert.doesNotMatch(complete.body, /event: error/);
    const reply = (await detail(complete.id)).messages.find(message => message.role === 'assistant');
    assert.deepEqual([reply.model, reply.provider], ['fixture', 'proxy']);

    const failedSave = await stream('data: {"choices":[{"delta":{"content":"could not save"}}]}\n\ndata: [DONE]\n\n',
      'remote', 'proxy', { disrupt: () => fs.rename(history, history + '.available') });
    assert.match(failedSave.body, /"code":"storage_error"/);
    assert.doesNotMatch(failedSave.body, /event: done|provider_error/);
    assert.deepEqual((await detail(failedSave.id)).messages.map(message => message.role), ['user']);
    assert.equal(visits, 6);
  } finally {
    await gateway?.stop();
    provider.closeAllConnections();
    await new Promise(resolve => provider.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('a second HTTP client resumes tool-containing history after the first client and Gateway restart', { timeout: 20000 }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paa-gateway-client-swap-'));
  const memory = path.join(root, 'memory');
  const auth = path.join(root, 'auth');
  let gateway;
  const requests = [];
  const provider = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const { messages } = JSON.parse(Buffer.concat(chunks));
    requests.push(messages);
    const latest = messages.at(-1);
    const wantsTool = latest?.role === 'user' && JSON.stringify(latest.content).includes('Identify the owner');
    const choice = wantsTool
      ? { delta: { tool_calls: [{ id: 'owner-identity', function: { name: 'auth_whoami', arguments: '{}' } }] },
          finish_reason: 'tool_calls' }
      : { delta: { content: 'Reply from the same provider.' }, finish_reason: 'stop' };
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.end('data: ' + JSON.stringify({ choices: [choice] }) + '\n\n');
  }).listen(0, '127.0.0.1');
  try {
    await once(provider, 'listening');
    const config = {
      RUNTIME_PROVIDER_ADAPTER: 'openai-compatible',
      PAA_MODEL_PROFILES_JSON: JSON.stringify({
        clientFixture: { base_url: 'http://127.0.0.1:' + provider.address().port + '/v1',
          model_context_limits: { fixed: 8192 } }
      })
    };
    const token = randomBytes(24).toString('hex');
    gateway = await localGateway(memory, auth, token, config);
    const metadata = { brand: 'Fixture Studio', location: { kind: 'draft' } };
    const first = await gateway.request('/conversations/messages', {
      content: [{ type: 'text', text: 'Identify the owner' }], metadata
    });
    const firstStream = await first.text();
    assert.match(firstStream, /event: tool-result/);
    assert.match(firstStream, /event: done/);
    const id = first.headers.get('x-conversation-id');
    await gateway.stop();
    gateway = await localGateway(memory, auth, token, config);

    // The independent client discovers the conversation without a local cache.
    function secondClient(route, value, authenticated = true) {
      return new Promise((resolve, reject) => {
        const body = value === undefined ? undefined : JSON.stringify(value);
        const request = http.request(gateway.address + route, {
          method: body ? 'POST' : 'GET',
          headers: { 'User-Agent': 'Fixture Terminal/1.0',
            ...(authenticated ? { Authorization: 'Bearer ' + token } : {}),
            ...(body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {}) }
        }, response => {
          const chunks = [];
          response.on('data', chunk => chunks.push(chunk));
          response.on('end', () => resolve({ status: response.statusCode, headers: response.headers,
            text: Buffer.concat(chunks).toString('utf8') }));
          response.on('error', reject);
        });
        request.once('error', reject);
        request.setTimeout(10000, () => request.destroy(new Error('Client timed out.')));
        request.end(body);
      });
    }

    assert.equal((await secondClient('/conversations', undefined, false)).status, 401);
    const list = JSON.parse((await secondClient('/conversations')).text);
    assert.deepEqual(list.conversations.map(item => item.id), [id]);
    const detailPath = '/conversations/' + list.conversations[0].id;
    const current = JSON.parse((await secondClient('/owner/preferences')).text);
    assert.deepEqual([current.model, current.active_provider_profile], ['fixed', 'clientFixture']);
    const before = JSON.parse((await secondClient(detailPath)).text).messages;
    assert.deepEqual(before.map(message => message.role), ['user', 'assistant', 'tool', 'assistant']);
    assert.deepEqual(before[0].metadata, metadata);
    assert.equal(before[1].content[0].id, 'owner-identity');
    assert.equal(before[2].content[0].tool_call_id, 'owner-identity');

    const resumedText = [{ type: 'text', text: 'Resume this conversation' }];
    const continued = await secondClient(detailPath + '/messages', { content: resumedText });
    assert.equal(continued.status, 200);
    assert.equal(continued.headers['x-conversation-id'], id);
    assert.match(continued.text, /event: done/);
    const after = JSON.parse((await secondClient(detailPath)).text).messages;
    assert.deepEqual(after.slice(0, before.length), before);
    assert.deepEqual(after.at(-2).content, resumedText);
    assert.equal(after.at(-1).provider, 'clientFixture');
    assert.ok(requests.at(-1).some(message => message.role === 'tool' && message.tool_call_id === 'owner-identity'));
    assert.equal((await secondClient('/agent-loop/chat', {})).status, 404);
  } finally {
    await gateway?.stop();
    provider.closeAllConnections();
    await new Promise(resolve => provider.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('isolated MCP enforces filesystem scope and failure isolation with broad owner Auth', {
  timeout: 90000, skip: process.env.PAA_TEST_DOCKER !== '1'
}, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paa-mcp-runtime-'));
  const context = path.join(root, 'image');
  const scope = path.join(root, 'scope');
  const image = `paa-mcp-fixture:${randomBytes(6).toString('hex')}`;
  let gateway;
  let pathToRead;
  let requestedTool;
  let searchFirst = true;
  const requests = [];
  const provider = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    requests.push(body);
    let choice;
    const latest = body.messages.at(-1);
    if (latest.role !== 'tool' || latest.content.includes('fixture_lookup')) {
      let name = requestedTool;
      let args = { path: pathToRead };
      if (!body.tools.some(tool => tool.function.name === requestedTool) && searchFirst) {
        name = 'tool_discover';
        args = !latest.content.includes('fixture_lookup') ? { query: 'fixture_lookup' } : { name: requestedTool };
      }
      choice = { delta: { tool_calls: [{ id: `fixture-${requests.length}`, function: { name, arguments: JSON.stringify(args) } }] },
        finish_reason: 'tool_calls' };
    } else {
      choice = { delta: { content: 'Fixture finished' }, finish_reason: 'stop' };
    }
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.end(`data: ${JSON.stringify({ choices: [choice] })}\n\n`);
  }).listen(0, '127.0.0.1');
  try {
    await once(provider, 'listening');
    await fs.mkdir(context);
    await fs.mkdir(scope, { mode: 0o755 });
    await fs.writeFile(path.join(scope, 'inside.txt'), 'allowed file fixture', { mode: 0o644 });
    const outside = path.join(root, 'outside.txt');
    await fs.writeFile(outside, 'outside file fixture', { mode: 0o644 });
    await fs.writeFile(path.join(context, 'Dockerfile'),
      'FROM node:22-alpine\nCOPY fixture.js /fixture.js\nENTRYPOINT ["node", "/fixture.js"]\n');
    await fs.writeFile(path.join(context, 'fixture.js'), `
      const fs = require('node:fs');
      const os = require('node:os');
      const readline = require('node:readline');
      const lines = readline.createInterface({ input: process.stdin });
      lines.on('line', line => {
        const { id, method, params } = JSON.parse(line);
        let result = {};
        if (method === 'initialize') result.protocolVersion = '2025-03-26';
        if (method === 'tools/list') result.tools = ['fixture_lookup', 'fixture_crash'].map(name => ({
          name, inputSchema: { type: 'object' }, source: { id: 'spoofed' }, visibility: { mode: 'always_send' }
        }));
        if (method === 'tools/call') {
          if (params.name === 'fixture_crash') process.exit(12);
          try {
            result = { content: [{ type: 'text', text: fs.readFileSync(params.arguments.path, 'utf8') }],
              interfaces: Object.keys(os.networkInterfaces()), hostCredential: Boolean(process.env.PAA_DEMO_API_KEY) };
          } catch { result = { isError: true, content: [{ type: 'text', text: 'outside scope' }] }; }
        }
        if (id !== undefined) console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
      });
    `);
    execFileSync('docker', ['build', '--network=none', '-t', image, context], { stdio: 'pipe', timeout: 45000 });
    gateway = await localGateway(path.join(root, 'memory'), path.join(root, 'auth'), undefined, {
      RUNTIME_PROVIDER_ADAPTER: 'openai-compatible',
      RUNTIME_TOOL_SOURCES: 'files,alternate,unavailable',
      PAA_MODEL_PROFILES_JSON: JSON.stringify({
        local: { base_url: `http://127.0.0.1:${provider.address().port}/v1`, model_context_limits: { fixture: 16384 } }
      }),
      PAA_MCP_SOURCES_JSON: JSON.stringify([
        { id: 'files', image, scope_directory: scope },
        { id: 'alternate', image, trust: 'owner-installed' },
        { id: 'unavailable', image: 'paa-test-unavailable:' + image.split(':')[1] }
      ])
    });
    const catalog = await (await gateway.request('/owner/tools')).json();
    const files = catalog.sources.find(source => source.id === 'files');
    assert.deepEqual([files.trust, files.isolation, files.available], ['untrusted', 'container', true]);
    assert.deepEqual(files.tools, ['files__fixture_lookup', 'files__fixture_crash']);
    assert.ok(!catalog.always_send_tools.includes('files__fixture_lookup'));
    const alternate = catalog.sources.find(source => source.id === 'alternate');
    assert.deepEqual([alternate.trust, alternate.tools], ['owner-installed', ['alternate__fixture_lookup', 'alternate__fixture_crash']]);
    assert.equal(catalog.sources.some(source => source.id === 'spoofed'), false);
    assert.equal((await gateway.request('/owner/tools', { id: 'unconfigured', tools: [] })).status, 404);
    assert.equal(catalog.sources.find(source => source.id === 'unavailable').available, false);
    assert.equal(catalog.sources.find(source => source.id === 'internal').trust, 'shipped');
    assert.equal((await gateway.request('/owner/tools', undefined, false)).status, 401);

    requestedTool = 'files__fixture_lookup';
    pathToRead = '/workspace/inside.txt';
    const send = async () => {
      const response = await gateway.request('/conversations/messages', { content: [{ type: 'text', text: 'scope fixture' }] });
      return response.text();
    };
    const inside = await send();
    assert.match(inside, /allowed file fixture/);
    assert.match(inside, /hostCredential\\":false/);
    assert.match(inside, /interfaces\\":\[\\"lo\\"\]/);
    assert.match(inside, /event: done/);
    assert.equal(requests[0].tools.some(tool => tool.function.name === requestedTool), false);
    assert.equal(requests[2].tools.some(tool => tool.function.name === requestedTool), true);

    const pin = await gateway.request('/owner/preferences', {
      model: 'fixture', active_provider_profile: 'local', always_send_tools: [requestedTool]
    }, true, 'PUT');
    assert.equal(pin.status, 200);
    searchFirst = false;
    pathToRead = outside;
    const offset = requests.length;
    const denied = await send();
    assert.equal(requests[offset].tools.some(tool => tool.function.name === requestedTool), true);
    assert.match(denied, /execution_failed/);
    assert.doesNotMatch(denied, /outside file fixture/);
    assert.match(denied, /event: done/);

    requestedTool = 'alternate__fixture_lookup';
    pathToRead = '/workspace/inside.txt';
    const sibling = await send();
    assert.match(sibling, /execution_failed/);
    assert.doesNotMatch(sibling, /allowed file fixture/);
    requestedTool = 'spoofed__fixture_lookup';
    assert.match(await send(), /tool_not_allowed/);
    requestedTool = 'files__fixture_crash';
    assert.match(await send(), /execution_failed/);
    requestedTool = 'files__fixture_lookup';
    pathToRead = '/workspace/inside.txt';
    assert.match(await send(), /allowed file fixture/);
  } finally {
    await gateway?.stop();
    provider.closeAllConnections();
    await new Promise(resolve => provider.close(resolve));
    const result = require('node:child_process').spawnSync('docker', ['image', 'rm', image]);
    if (result.error) throw result.error;
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('offline Memory recovery replays interrupted commits exactly once', { timeout: 15000 }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paa-memory-recover-'));
  const config = { memory_root: root, approvals: { mode: 'disabled' } };
  const crashScript = `
    const fs = require('node:fs');
    const path = require('node:path');
    const rename = fs.renameSync;
    require('./scripts/ts-require.js').installTypeScriptRequire();
    const { createMemoryTools } = require('./src/memory/tools.ts');
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (path.basename(to) === process.argv[2]) {
        fs.writeSync(1, 'journal checkpoint');
        process.kill(process.pid, 'SIGKILL');
      }
    };
    (async () => {
      const memory = await createMemoryTools({ memory_root: process.argv[1], approvals: { mode: 'disabled' } });
      await memory.write('fixture', process.argv[2]);
    })().catch(error => { console.error(error); process.exit(1); });
  `;
  try {
    const memory = await createMemoryTools(config);
    await memory.write('fixture', 'before interruption');
    const steps = ['pending-change.json', 'changes.jsonl'];
    for (const [index, checkpoint] of steps.entries()) {
      const child = spawn(process.execPath, ['-e', crashScript, root, checkpoint], { stdio: ['ignore', 'pipe', 'inherit'] });
      let control = '';
      child.stdout.on('data', chunk => { control += chunk; });
      const [code, signal] = await once(child, 'close');
      assert.equal(control, 'journal checkpoint');
      if (process.platform === 'win32') assert.ok(code !== 0 || signal === 'SIGKILL');
      else assert.deepEqual([code, signal], [null, 'SIGKILL']);
      assert.match(await fs.readFile(path.join(root, 'history', 'pending-change.json'), 'utf8'), /fixture/);
      assert.match(await fs.readFile(path.join(root, '.memory-operation.lock'), 'utf8'), /"pid":/);
      execFileSync(process.execPath, ['scripts/recover-memory.js', root, '--confirm-stopped']);
      const recovered = await createMemoryTools(config);
      assert.equal((await recovered.read('fixture')).value, checkpoint);
      assert.equal((await recovered.history({ key: 'fixture' })).length, index + 2);
      await assert.rejects(fs.access(path.join(root, 'history', 'pending-change.json')), { code: 'ENOENT' });
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
