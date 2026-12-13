const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { mkdtemp, mkdir, readFile, rm, writeFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
require('../../scripts/ts-require.js').installTypeScriptRequire();
const { createMemoryTools } = require('../../src/memory/tools.ts');

const fixture = resolve('test/fixtures/portable-components.cjs');

async function stop(gateway) {
  if (!gateway || gateway.child.exitCode !== null || gateway.child.signalCode !== null) return;
  const exited = once(gateway.child, 'exit');
  gateway.child.kill();
  await exited;
}

async function start(memoryRoot, authRoot, token, overrides = {}) {
  const reservation = createServer().listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  const base = 'http://127.0.0.1:' + port;
  const child = spawn(process.execPath, ['scripts/serve.js'], {
    env: {
      PATH: process.env.PATH, RUNTIME_MEMORY_ROOT: memoryRoot, PAA_AUTH_STATE_ROOT: authRoot,
      RUNTIME_PROVIDER_ADAPTER: 'local-fixture', PAA_MODEL_ADAPTER_MODULE: fixture,
      PAA_MODEL_PROFILES_JSON: JSON.stringify({ local: {
        base_url: 'http://127.0.0.1:7711', model_context_limits: { fixture: 131072 }
      } }),
      PAA_PORT: String(port), PAA_DEMO_API_KEY: token, ...overrides
    },
    stdio: ['ignore', 'ignore', 'inherit']
  });
  const gateway = {
    child,
    request(path, { body, method = 'GET', credential = token } = {}) {
      return fetch(base + path, {
        method, headers: { 'Content-Type': 'application/json', 'X-API-Key': credential },
        ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(5000)
      });
    }
  };
  try {
    for (let attempt = 0; attempt < 100 && child.exitCode === null; attempt++) {
      try {
        if ((await fetch(base + '/health', { signal: AbortSignal.timeout(150) })).ok) return gateway;
      } catch {}
      await delay(50);
    }
    throw new Error('Gateway did not start for the portable component fixture.');
  } catch (error) {
    await stop(gateway);
    throw error;
  }
}

async function send(gateway, text, { id, parts = [] } = {}) {
  const response = await gateway.request(id ? '/conversations/' + id + '/messages' : '/conversations/messages', {
    method: 'POST', body: { content: [{ type: 'text', text }, ...parts] }
  });
  assert.equal(response.status, 200);
  const stream = await response.text();
  assert.match(stream, /event: done/);
  return { id: response.headers.get('x-conversation-id'), stream };
}

test('portable data backs independent live Memory and Auth replacements and survives semantic index removal',
  { timeout: 30_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'paa-portable-components-'));
    const originalRoot = join(root, 'original-memory');
    const originalAuth = join(root, 'original-auth');
    const replacement = join(root, 'replacement-memory');
    const authReplacement = join(root, 'replacement-auth');
    const owner = randomUUID();
    const newOwner = randomUUID();
    const memory = await createMemoryTools({ memory_root: originalRoot, approvals: { mode: 'disabled' } });
    const note = await memory.write('documents/trip', { text: 'A seaside walk along the shore.' });
    const [previous] = await memory.history({ key: note.key });
    await memory.edit(note.key, { reviewed: true });
    await memory.write('skills/day-plan', { instructions: 'Reply with portable skill marker.' });
    await memory.write('skills/disabled', { instructions: 'Ordinary note marker' });
    await memory.write('documents/ordinary', { text: 'Ordinary note marker' });
    await memory.write('preferences', { model: 'fixture', active_provider_profile: 'local',
      enabled_skills: ['skills/day-plan'] });
    const image = { type: 'image', url: 'https://fixture.invalid/example.png' };
    let gateway;
    try {
      gateway = await start(originalRoot, originalAuth, owner);
      const conversation = await send(gateway, 'identity', { parts: [image] });
      assert.match(conversation.stream, /local-owner/);
      assert.match((await send(gateway, 'permissions')).stream, /allowed\\":true/);
      assert.match((await send(gateway, 'authdata')).stream, /approval_rules/);
      const archive = await (await gateway.request('/owner/memory/export')).json();
      assert.ok(archive.auth.audit_records.some(record => record.actor_id === 'local-owner'));
      assert.ok(!JSON.stringify(archive.auth).includes(owner));
      await stop(gateway);
      await mkdir(replacement);
      const { auth, protected_credentials, ...portableMemory } = archive;
      await writeFile(join(replacement, 'open-memory.json'), JSON.stringify(portableMemory));
      gateway = await start(replacement, originalAuth, owner, { PAA_MEMORY_MODULE: fixture });
      const topic = await send(gateway, 'memory');
      assert.match(topic.stream, /seaside walk/);
      assert.match((await send(gateway, 'skill')).stream, /portable skill marker/);
      assert.match((await send(gateway, 'unapproved')).stream, /execution_failed/);
      assert.match((await send(gateway, 'note')).stream, /Ordinary note marker/);
      const details = await (await gateway.request('/conversations/' + conversation.id)).json();
      assert.ok(details.messages.some(message => message.content.some(part => part.type === 'image' && part.url === image.url)));
      const resumed = await send(gateway, 'follow-up', { id: conversation.id });
      assert.equal(resumed.id, conversation.id);
      const restored = await gateway.request('/owner/memory/restore', { method: 'POST',
        body: { path: note.key, version: previous.id } });
      assert.equal(restored.status, 200);
      const stored = JSON.parse(await readFile(join(replacement, 'open-memory.json'), 'utf8'));
      assert.equal(stored.history.find(record => record.id === previous.id).operation, 'write');
      assert.deepEqual(stored.entries.find(record => record.key === note.key).value, note.value);
      assert.ok(stored.entries.some(record => record.key === 'skills/day-plan'));
      await stop(gateway);

      await mkdir(authReplacement);
      await writeFile(join(authReplacement, 'portable-auth.json'), JSON.stringify(auth));
      const index = join(root, 'vectors.json');
      await writeFile(index, JSON.stringify([{ vector: [1, 0], text: note.value.text }]));
      const options = {
        PAA_MEMORY_MODULE: fixture, PAA_AUTH_MODULE: fixture, RUNTIME_TOOL_SOURCES: 'search',
        PAA_TOOL_SOURCES_JSON: JSON.stringify([{ id: 'search', trust: 'trusted', source_kind: 'local-fixture',
          index_file: index, adapter_module: fixture }])
      };
      gateway = await start(replacement, authReplacement, newOwner, options);
      assert.equal((await gateway.request('/conversations', { credential: owner })).status, 401);
      assert.match((await send(gateway, 'identity')).stream, /local-owner/);
      assert.match((await send(gateway, 'permissions')).stream, /allowed\\":true/);
      assert.match((await send(gateway, 'authdata')).stream, /approval_rules/);
      const movedAuth = await (await gateway.request('/owner/auth/export')).json();
      assert.deepEqual(movedAuth.actors, auth.actors);
      assert.deepEqual(movedAuth.policies, auth.policies);
      assert.deepEqual(movedAuth.approval_rules, auth.approval_rules);
      for (const record of auth.audit_records) {
        assert.deepEqual(movedAuth.audit_records.find(candidate => candidate.id === record.id), record);
      }
      const save = await gateway.request('/owner/preferences', { method: 'PUT', body: {
        model: 'fixture', active_provider_profile: 'local',
        always_send_tools: ['search__similar', 'missing__tool', 'memory_search', 'auth_whoami']
      } });
      assert.equal(save.status, 200);
      await stop(gateway);
      gateway = await start(replacement, authReplacement, newOwner, options);
      assert.match((await send(gateway, 'semantic')).stream, /seaside walk/);
      assert.match((await send(gateway, 'memory')).stream, /seaside walk/);
      const importGaps = await (await gateway.request('/owner/memory/import-gaps')).json();
      assert.ok(importGaps.gaps.some(gap => gap.tool === 'missing__tool'));
      await rm(index);
      assert.match((await send(gateway, 'memory')).stream, /seaside walk/);
      const preserved = await (await gateway.request('/owner/memory/export')).json();
      assert.deepEqual(preserved.entries.find(record => record.key === note.key).value, note.value);
    } finally {
      await stop(gateway);
      await rm(root, { recursive: true, force: true });
    }
  });
