const assert = require('node:assert/strict');
const { execFile, spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { promisify } = require('node:util');

require('../../scripts/ts-require.js').installTypeScriptRequire();
const { createMemoryTools } = require('../../src/memory/tools.ts');

const run = promisify(execFile);

test('owner client discloses the current destination and requires confirmation before sending', { timeout: 25_000 }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paa-ts-client-'));
  const requests = [];
  let gateway;
  const provider = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks));
    requests.push({ path: request.url, payload });
    const latest = payload.messages.at(-1);
    const denied = latest.role === 'user' && JSON.stringify(latest.content).includes('check denied tool');
    const choice = denied
      ? { delta: { tool_calls: [{ id: 'denied-fixture', function: { name: 'auth_whoami', arguments: '{}' } }] },
          finish_reason: 'tool_calls' }
      : { delta: { content: 'Provider reply' }, finish_reason: 'stop' };
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.end('data: ' + JSON.stringify({ choices: [choice] }) + '\n\n');
  }).listen(0, '127.0.0.1');
  try {
    await once(provider, 'listening');
    const token = randomBytes(24).toString('hex');
    const origin = `http://127.0.0.1:${provider.address().port}`;
    const authModule = path.join(root, 'restricted-auth.cjs');
    await fs.writeFile(authModule, `
      const { createAuthProvider } = require(${JSON.stringify(path.resolve('src/auth/provider.ts'))});
      exports.createAuthProvider = async config => {
        const source = await createAuthProvider(config);
        return { ...source, authorizeContext: (context, request) => request.resource === 'tool:internal:auth_whoami'
          ? Promise.resolve(false) : source.authorizeContext(context, request) };
      };
    `);
    const env = {
      ...process.env,
      RUNTIME_MEMORY_ROOT: path.join(root, 'memory'),
      RUNTIME_PROVIDER_ADAPTER: 'openai-compatible',
      RUNTIME_AUTH_MODE: 'enforced',
      PAA_OWNER_TOKEN_FILE: '',
      PAA_DEMO_API_KEY: token,
      PAA_PORT: '0',
      PAA_HOST: '127.0.0.1',
      PAA_AUTH_STATE_ROOT: path.join(root, 'auth'),
      PAA_AUTH_MODULE: authModule,
      PAA_MODEL_ID: '',
      PAA_DEFAULT_PROVIDER: '',
      PAA_MODEL_PROFILES_JSON: JSON.stringify({
        alpha: { base_url: origin + '/v1', model_context_limits: { first: 8192 } },
        beta: { base_url: origin + '/v2', processing_location: 'remote', model_context_limits: { second: 8192 } }
      })
    };
    const memory = await createMemoryTools({ memory_root: env.RUNTIME_MEMORY_ROOT, approvals: { mode: 'disabled' } });
    await memory.write('tool-visibility', [{ source_id: 'peer-source', name: 'lookup' }]);
    gateway = spawn(process.execPath, ['scripts/serve.js'], { env, stdio: ['ignore', 'pipe', 'inherit'] });
    let startup = '';
    let base;
    for await (const chunk of gateway.stdout) {
      startup += chunk;
      base = /listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(startup)?.[1];
      if (base) break;
    }
    assert.ok(base);
    const headers = { 'X-API-Key': token, 'Content-Type': 'application/json' };
    const owner = (route, method = 'GET', body, extraHeaders) =>
      fetch(base + route, { method, headers: { ...headers, ...extraHeaders }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const client = (...args) => run(process.execPath, ['scripts/client.js', ...args], {
      env: { ...process.env, PAA_GATEWAY_URL: base, PAA_OWNER_TOKEN_FILE: '', PAA_DEMO_API_KEY: token }
    });
    const choose = (model, active_provider_profile) => owner('/owner/preferences', 'PUT', { model, active_provider_profile });

    assert.equal((await owner('/owner/model-disclosure')).status, 503);
    const unchosen = await owner('/conversations/messages', 'POST', { content: [{ type: 'text', text: 'ambiguous' }] });
    assert.equal((await unchosen.json()).code, 'model_unavailable');
    assert.equal(requests.length, 0);

    assert.equal((await choose('first', 'alpha')).status, 200);
    const imported = await (await owner('/owner/memory/compatibility')).json();
    assert.ok(imported.gaps.some(gap => gap.tool === 'peer-source__lookup'));
    const first = (await (await owner('/owner/model-disclosure')).json()).selection_id;
    await assert.rejects(client('send', 'confirmation required'), error => {
      assert.match(error.stderr, /Model first via provider alpha/);
      assert.match(error.stderr, /\/v1\/chat\/completions/);
      assert.match(error.stderr, /on the Gateway device/);
      assert.match(error.stderr, /--confirm-selection/);
      return true;
    });
    assert.equal(requests.length, 0);
    assert.equal((await choose('second', 'beta')).status, 200);
    const stale = await owner('/conversations/messages', 'POST',
      { content: [{ type: 'text', text: 'stale confirmation' }] }, { 'If-PAA-Model-Selection': first });
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).code, 'model_selection_changed');
    assert.equal((await (await owner('/conversations')).json()).total, 0);
    const current = (await (await owner('/owner/model-disclosure')).json()).selection_id;
    await assert.rejects(client('send', 'stale argument', '--confirm-selection', first), /left unsent/);
    assert.equal(requests.length, 0);

    const result = await client('send', 'confirmed', '--confirm-selection', current);
    assert.match(result.stdout, /Provider reply/);
    assert.match(result.stderr, /on another machine/);
    assert.deepEqual(requests.map(item => [item.path, item.payload.model]), [['/v2/chat/completions', 'second']]);
    const id = /Conversation ([A-Za-z0-9_-]+)/.exec(result.stderr)[1];
    const resumed = await client('resume', id, 'another confirmed message', '--confirm-selection', current);
    assert.match(resumed.stdout, /Provider reply/);
    assert.equal(requests.length, 2);
    assert.equal(JSON.parse((await client('show', id)).stdout).messages.length, 4);
    const archive = JSON.parse((await client('export', '--portable')).stdout);
    assert.equal(archive.conversation_records.length, 1);
    assert.equal(archive.preferences.active_provider_profile, 'beta');
    assert.equal(archive.auth.identities[0].id, 'local-owner');
    assert.equal(Object.hasOwn(archive, 'memory_root'), false);

    const denied = await owner('/conversations/messages', 'POST',
      { content: [{ type: 'text', text: 'check denied tool' }] });
    const deniedStream = await denied.text();
    assert.match(deniedStream, /"error_code":"not_permitted"/);
    assert.match(deniedStream, /event: done/);
    const restricted = requests.at(-2).payload.tools.find(tool => tool.function.name === 'auth_whoami');
    assert.match(restricted.function.description, /not permitted/i);
    assert.doesNotMatch(JSON.stringify(requests.at(-1).payload.messages.at(-1)), /local-owner/);

    assert.equal((await owner('/owner/preferences', 'PUT',
      { model: 'second', active_provider_profile: 'beta', always_send_tools: [] })).status, 200);
    const reopened = await (await owner('/owner/memory/compatibility')).json();
    assert.equal(reopened.gaps.some(gap => gap.tool === 'peer-source__lookup'), false);
    const revised = JSON.parse((await client('export', '--portable')).stdout);
    assert.deepEqual(revised.tool_visibility, []);
  } finally {
    if (gateway && gateway.exitCode === null) {
      const exited = once(gateway, 'exit');
      gateway.kill();
      await exited;
    }
    provider.closeAllConnections();
    await new Promise(resolve => provider.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('native token file requires owner-only permissions and stays outside Memory', { skip: process.platform === 'win32' }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paa-ts-token-'));
  try {
    const memory = path.join(root, 'memory');
    await fs.mkdir(memory);
    const filename = path.join(memory, 'owner-token');
    const token = randomBytes(20).toString('hex');
    await fs.writeFile(filename, token, { mode: 0o600 });
    const env = { ...process.env, RUNTIME_MEMORY_ROOT: memory, PAA_AUTH_STATE_ROOT: path.join(root, 'auth'),
      PAA_OWNER_TOKEN_FILE: filename, PAA_DEMO_API_KEY: '' };
    await assert.rejects(run(process.execPath, ['scripts/serve.js'], { env, timeout: 5000 }), /outside Memory/);
    const healthy = path.join(root, 'safe-token');
    await fs.rename(filename, healthy);
    await fs.chmod(healthy, 0o644);
    env.PAA_OWNER_TOKEN_FILE = healthy;
    await assert.rejects(run(process.execPath, ['scripts/serve.js'], { env, timeout: 5000 }), /private file/);
    const { ownerToken } = require('../../scripts/owner-token.js');
    await fs.chmod(healthy, 0o600);
    assert.equal(ownerToken(env), token);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
