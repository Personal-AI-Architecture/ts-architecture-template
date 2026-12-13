const assert = require('node:assert/strict');
const { execFile, execFileSync, spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { promisify } = require('node:util');

require('../../scripts/ts-require.js').installTypeScriptRequire();
const { createMemoryTools } = require('../../src/memory/tools.ts');
const { applyProductDefaults, getBootstrapPrompt, PRODUCT_DEFAULTS_LOCK } = require('../../scripts/product-defaults.js');

test('retrying a partial product install keeps ownership checkpoints', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paa-product-retry-'));
  try {
    const memory = await createMemoryTools({ memory_root: root, approvals: { mode: 'disabled' } });
    const manifest = { schema_version: 1, product_id: 'review', records: { 'starter/a': 'A', 'starter/b': 'B' } };
    const writes = { ...memory, async write(key, ...args) {
      if (key === 'starter/b') throw new Error('simulated record write failure');
      return memory.write(key, ...args);
    } };
    await assert.rejects(applyProductDefaults(writes, manifest), /simulated record write failure/);
    await assert.rejects(getBootstrapPrompt(memory), /operation was interrupted/);
    assert.equal((await memory.read('product-defaults')).value.records['starter/a'].revision,
      (await memory.read('starter/a')).revision);
    assert.deepEqual((await applyProductDefaults(memory, manifest)).installed, ['starter/b']);
    assert.deepEqual((await applyProductDefaults(memory, null)).removed.sort(), ['starter/a', 'starter/b']);
    assert.deepEqual(await memory.list({ prefix: 'starter/' }), []);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('offline recovery clears an interrupted product lock and parallel CLI retries serialize', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paa-product-lock-'));
  try {
    const manifestPath = path.join(root, 'product.json');
    const manifest = { schema_version: 1, product_id: 'review', records: { 'starter/a': 'A' } };
    await fs.writeFile(manifestPath, JSON.stringify(manifest));
    const pid = Number(execFileSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8' }).trim());
    const lockPath = path.join(root, PRODUCT_DEFAULTS_LOCK);
    await fs.writeFile(lockPath, JSON.stringify({ pid, host: os.hostname() }));
    execFileSync(process.execPath, ['scripts/recover-memory.js', root, '--confirm-stopped']);
    await assert.rejects(fs.stat(lockPath), { code: 'ENOENT' });
    const install = () => promisify(execFile)(process.execPath, ['scripts/product-defaults.js', 'apply', manifestPath], {
      env: { ...process.env, RUNTIME_MEMORY_ROOT: root }, timeout: 8_000
    });
    const results = (await Promise.all([install(), install()])).map(result => JSON.parse(result.stdout));
    assert.deepEqual(results.flatMap(result => result.installed), ['starter/a']);
    const memory = await createMemoryTools({ memory_root: root, approvals: { mode: 'disabled' } });
    assert.equal((await memory.read('product-defaults')).value.records['starter/a'].revision,
      (await memory.read('starter/a')).revision);
    assert.deepEqual((await applyProductDefaults(memory, null)).removed, ['starter/a']);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('recovering an interrupted checkpoint tracks only its own write and preserves owner changes', async (t) => {
  const scenarios = [
    { name: 'no owner changes', edit: async () => {}, present: false },
    { name: 'owner writes identical bytes', edit: (memory) => memory.write('starter/a', 'A'), present: true },
    { name: 'owner deletes the installed record', edit: (memory) => memory.delete('starter/a'), present: false }
  ];
  for (const scenario of scenarios) {
    await t.test(scenario.name, async () => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paa-product-checkpoint-'));
      try {
        const memory = await createMemoryTools({ memory_root: root, approvals: { mode: 'disabled' } });
        const manifest = { schema_version: 1, product_id: 'review', records: { 'starter/a': 'A' } };
        const writes = { ...memory, async write(key, ...args) {
          const result = await memory.write(key, ...args);
          if (key === 'starter/a') throw new Error('simulated interruption after committing the record');
          return result;
        } };
        await assert.rejects(applyProductDefaults(writes, manifest), /simulated interruption/);
        const before = (await memory.read('product-defaults')).value.pending;
        assert.equal((await memory.read('starter/a')).revision, before.revision);
        await scenario.edit(memory);
        const ownerRecord = await memory.read('starter/a');
        assert.deepEqual((await applyProductDefaults(memory, manifest)).installed, []);
        await applyProductDefaults(memory, null);
        assert.deepEqual(await memory.read('starter/a'), scenario.present ? ownerRecord : null);
        assert.equal(await memory.read('product-defaults'), null);
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    });
  }
});

async function listener(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function startGateway(root, provider, source) {
  const socket = net.createServer();
  const port = await listener(socket);
  await new Promise(resolve => socket.close(resolve));
  const env = {
    PATH: process.env.PATH, RUNTIME_MEMORY_ROOT: root, RUNTIME_AUTH_MODE: 'enforced',
    RUNTIME_PROVIDER_ADAPTER: 'openai-compatible', PAA_PORT: String(port), PAA_DEMO_API_KEY: 'fixture-owner',
    PAA_MODEL_PROFILES_JSON: JSON.stringify({ local: {
      base_url: provider + '/v1', model_context_limits: { generic: 16000, alternate: 16000 }
    } }),
    ...(source ? {
      RUNTIME_TOOL_SOURCES: source,
      PAA_MCP_SOURCES_JSON: JSON.stringify([{ id: source, url: provider + '/mcp/' + source, trust: 'trusted' }])
    } : {})
  };
  const child = spawn(process.execPath, ['scripts/serve.js'], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  let errors = '';
  child.stderr.on('data', chunk => { errors = (errors + chunk).slice(-2000); });
  const base = `http://127.0.0.1:${port}`;
  const exit = once(child, 'exit');
  async function stop() {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exit;
  }
  try {
    for (let n = 0; n < 60; n++) {
      try { if ((await fetch(base + '/health', { signal: AbortSignal.timeout(400) })).ok) break; } catch {}
      if (child.exitCode !== null || n === 59) throw new Error('Test gateway did not start. ' + errors);
      await new Promise(resolve => setTimeout(resolve, 60));
    }
    return { base, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

function brandedClient(base, route, payload) {
  return new Promise((resolve, reject) => {
    const body = payload ? JSON.stringify(payload) : undefined;
    const request = http.request(base + route, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer fixture-owner', 'User-Agent': 'Example Workspace',
        ...(body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {}) }
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      response.on('error', reject);
    });
    request.on('error', reject);
    request.setTimeout(8000, () => request.destroy(new Error('Branded client timed out.')));
    request.end(body);
  });
}

test('product defaults bootstrap two products, preserve owner changes and can be removed', { timeout: 30000 }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paa-product-'));
  const gates = [];
  const requests = [];
  const toolCalls = [];
  const provider = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks));
    if (request.url.startsWith('/mcp/')) {
      const source = request.url.split('/').at(-1);
      if (!payload.id) return response.writeHead(202).end();
      let result = { protocolVersion: '2025-03-26', capabilities: {} };
      if (payload.method === 'tools/list') {
        result = { tools: [{ name: 'describe', description: 'Describe this product', inputSchema: { type: 'object' } }] };
      } else if (payload.method === 'tools/call') {
        toolCalls.push(source);
        result = { content: [{ type: 'text', text: `${source} product tool` }] };
      }
      response.writeHead(200, { 'Content-Type': 'application/json' });
      return response.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id, result }));
    }
    requests.push(payload);
    const previous = payload.messages[0]?.content;
    const prompt = typeof previous === 'string' ? previous : previous?.find(part => part.type === 'text')?.text;
    const entry = /^Start by using memory_read on "([^"]+)"/.exec(prompt ?? '');
    const turn = payload.messages.slice(payload.messages.findLastIndex(message => message.role === 'user'));
    const results = turn.filter(message => message.role === 'tool');
    const chosenTool = payload.tools.map(tool => tool.function.name).find(name => name.endsWith('__describe'));
    function call(name, args) {
      return { delta: { tool_calls: [{ index: 0, id: `fixture-${requests.length}`, type: 'function', function: {
        name, arguments: JSON.stringify(args)
      } }] }, finish_reason: 'tool_calls' };
    }
    let choice;
    if (entry && results.length === 0) choice = call('memory_read', { path: entry[1] });
    else if (chosenTool && results.length === 1) choice = call(chosenTool, {});
    else {
      const record = results[0] ? JSON.parse(results[0].content) : null;
      choice = { delta: { content: record?.value ?? 'Generic fixture reply' }, finish_reason: 'stop' };
    }
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.end(`data: ${JSON.stringify({ choices: [choice] })}\n\n`);
  });

  async function manifest(id, greeting, model) {
    const file = path.join(root, `${id}-${model}.json`);
    const entry = `instructions/${id}.md`;
    await fs.writeFile(file, JSON.stringify({ schema_version: 1, product_id: id, entry_point: entry,
      records: { [entry]: greeting, 'starter/notes.md': `Fixture notes from ${id} using ${model}`,
        preferences: { model, active_provider_profile: 'local', always_send_tools: ['memory_read', `${id}__describe`] } } }));
    return file;
  }

  async function send(gate, label, id) {
    const route = id ? `/conversations/${id}/messages` : '/conversations/messages';
    const response = await fetch(gate.base + route, { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': 'fixture-owner' },
      body: JSON.stringify({ content: [{ type: 'text', text: label }] }), signal: AbortSignal.timeout(8000) });
    assert.equal(response.status, 200);
    return { id: response.headers.get('x-conversation-id'), text: await response.text() };
  }

  function apply(memoryRoot, file) {
    const args = file ? ['apply', file] : ['remove'];
    return JSON.parse(execFileSync(process.execPath, ['scripts/product-defaults.js', ...args], {
      env: { PATH: process.env.PATH, RUNTIME_MEMORY_ROOT: memoryRoot }, encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    }));
  }

  try {
    const providerUrl = `http://127.0.0.1:${await listener(provider)}`;
    const writerRoot = path.join(root, 'writer');
    const travelRoot = path.join(root, 'travel');
    const writer = await manifest('writer', 'Writing product setup', 'generic');
    const travel = await manifest('travel', 'Travel product setup', 'generic');
    apply(writerRoot, writer);
    apply(travelRoot, travel);
    const writerGate = await startGateway(writerRoot, providerUrl, 'writer');
    gates.push(writerGate);
    const travelGate = await startGateway(travelRoot, providerUrl, 'travel');
    gates.push(travelGate);

    const first = await send(writerGate, 'Work on a story');
    assert.match(first.text, /Writing product setup/);
    assert.match((await send(travelGate, 'Plan a trip')).text, /Travel product setup/);
    assert.deepEqual(toolCalls.slice(0, 2), ['writer', 'travel']);
    const history = await brandedClient(writerGate.base, `/conversations/${first.id}`);
    assert.equal(history.status, 200);
    assert.ok(JSON.parse(history.body).messages.some(message => message.role === 'tool'));
    const resumed = await brandedClient(writerGate.base, `/conversations/${first.id}/messages`, {
      content: [{ type: 'text', text: 'Continue from the branded client' }]
    });
    assert.equal(resumed.status, 200);
    assert.match(resumed.body, /event: done/);
    await writerGate.stop();

    const memory = await createMemoryTools({ memory_root: writerRoot, approvals: { mode: 'disabled' } });
    await memory.write('instructions/writer.md', 'Owner-edited writing instructions');
    const original = await memory.write('notes/owner.md', 'Original owner notes', null);
    await memory.write('notes/owner.md', 'Owner-authored notes', original.revision);
    await assert.rejects(memory.write('notes/owner.md', 'Stale product edit', original.revision), { status_code: 409 });
    await assert.rejects(memory.delete('notes/owner.md', original.revision), { status_code: 409 });
    await memory.edit('preferences', { always_send_tools: ['memory_read'] });
    const protectedKeys = ['instructions/writer.md', 'notes/owner.md', 'preferences', `conversations/${first.id}`];
    const recordFiles = protectedKeys.map(key => path.join(writerRoot, 'records', encodeURIComponent(key) + '.json'));
    const ownerBefore = await Promise.all(recordFiles.map(file => fs.readFile(file)));

    const update = await manifest('writer', 'Updated shipped writing instructions', 'alternate');
    const updated = apply(writerRoot, update);
    assert.deepEqual(updated.notices.map(notice => notice.key).sort(), ['instructions/writer.md', 'preferences']);
    assert.deepEqual(updated.installed, ['starter/notes.md']);
    assert.deepEqual(await Promise.all(recordFiles.map(file => fs.readFile(file))), ownerBefore);
    assert.deepEqual(apply(writerRoot, update).notices, updated.notices);
    const updatedGate = await startGateway(writerRoot, providerUrl, 'writer');
    gates.push(updatedGate);
    assert.match((await send(updatedGate, 'Read the revised bootstrap')).text, /Owner-edited writing instructions/);
    assert.equal(requests.at(-1).model, 'generic');
    await updatedGate.stop();

    const removal = apply(writerRoot);
    assert.deepEqual(removal.removed, ['starter/notes.md']);
    assert.ok(removal.retained.includes('instructions/writer.md'));
    assert.deepEqual(await Promise.all(recordFiles.map(file => fs.readFile(file))), ownerBefore);
    assert.equal(await memory.read('starter/notes.md'), null);
    assert.equal(await memory.read('product-defaults'), null);
    const genericGate = await startGateway(writerRoot, providerUrl);
    gates.push(genericGate);
    assert.match((await send(genericGate, 'Use the generic system')).text, /Generic fixture reply/);
    assert.equal(requests.at(-1).messages.some(message => message.role === 'system'), false);
    assert.equal(requests.at(-1).tools.some(tool => tool.function.name.endsWith('__describe')), false);
  } finally {
    await Promise.all(gates.map(gate => gate.stop()));
    provider.closeAllConnections();
    await new Promise(resolve => provider.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  }
});
