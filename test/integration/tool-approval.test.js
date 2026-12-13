const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { mkdtemp, rename, rm } = require('node:fs/promises');
const { createServer, request: requestHttp } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exit = once(child, 'exit');
  child.kill();
  await exit;
}

async function start(root, token, providerPort) {
  const reservation = createServer();
  const port = await listen(reservation);
  await new Promise(resolve => reservation.close(resolve));
  const base = `http://127.0.0.1:${port}`;
  const destination = `http://127.0.0.1:${providerPort}`;
  const child = spawn(process.execPath, ['scripts/serve.js'], {
    env: {
      PATH: process.env.PATH,
      RUNTIME_MEMORY_ROOT: join(root, 'memory'),
      RUNTIME_AUTH_MODE: 'enforced',
      RUNTIME_PROVIDER_ADAPTER: 'openai-compatible',
      RUNTIME_TOOL_SOURCES: 'fixture',
      PAA_AUTH_STATE_ROOT: join(root, 'state'),
      PAA_DEMO_API_KEY: token,
      PAA_PORT: String(port),
      PAA_APPROVAL_TIMEOUT_MS: '2500',
      PAA_MODEL_PROFILES_JSON: JSON.stringify({
        local: { base_url: destination + '/v1', model_context_limits: { fixture: 16384 } }
      }),
      PAA_MCP_SOURCES_JSON: JSON.stringify([{ id: 'fixture', url: destination + '/mcp', trust: 'trusted' }])
    },
    stdio: ['ignore', 'ignore', 'inherit']
  });
  try {
    for (let attempt = 0; attempt < 100 && child.exitCode === null; attempt++) {
      try {
        const response = await fetch(base + '/health', { signal: AbortSignal.timeout(100) });
        if (response.ok) return { child, base };
      } catch {}
      await delay(50);
    }
    throw new Error('Approval fixture Gateway did not start.');
  } catch (error) {
    await stop(child);
    throw error;
  }
}

async function* events(body) {
  let buffer = '';
  for await (const part of body.pipeThrough(new TextDecoderStream())) {
    buffer += part;
    let position = buffer.indexOf('\n\n');
    while (position !== -1) {
      const frame = buffer.slice(0, position);
      buffer = buffer.slice(position + 2);
      const [name, data] = frame.split('\n');
      yield { event: name.slice(7), data: JSON.parse(data.slice(6)) };
      position = buffer.indexOf('\n\n');
    }
  }
}

test('canonical tool approvals stay pending, enforce authority and survive decision replay', { timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'paa-tool-approvals-'));
  const token = randomUUID();
  let executions = 0;
  let activeToolStart;
  let activeToolClose;
  let continuationRequests = 0;
  const provider = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks));
    if (request.url === '/mcp') {
      const result = { protocolVersion: '2025-03-26', capabilities: {} };
      if (payload.method === 'tools/list') result.tools = [
        { name: 'lookup_note', description: 'Look up a fixture note', inputSchema: { type: 'object' } }
      ];
      if (payload.method === 'tools/call') {
        executions++;
        if (activeToolStart) {
          response.once('close', activeToolClose);
          activeToolStart();
          return;
        }
        result.content = [{ type: 'text', text: 'fixture note read' }];
      }
      if (payload.id === undefined) return response.writeHead(202).end();
      return response.writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ jsonrpc: '2.0', id: payload.id, result }));
    }
    const hasToolResult = payload.messages.at(-1).role === 'tool';
    if (hasToolResult) continuationRequests++;
    const result = hasToolResult ?
      { delta: { content: 'fixture finished' }, finish_reason: 'stop' } :
      { delta: { tool_calls: [{ id: 'call_fixture', function: { name: 'fixture__lookup_note', arguments: '{}' } }] },
        finish_reason: 'tool_calls' };
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.end('data: ' + JSON.stringify({ choices: [result] }) + '\n\n');
  });
  let gateway;
  const providerPort = await listen(provider);
  const authFile = join(root, 'state', 'auth', 'state.json');
  function secondClient(path, body, method) {
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const request = requestHttp(gateway.base + path, {
        method, headers: { Authorization: `Bearer ${token}`, 'User-Agent': 'Fixture Approval Console',
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}) }
      }, response => {
        const chunks = [];
        response.on('data', chunk => chunks.push(chunk));
        response.on('end', () => resolve({
          status: response.statusCode,
          json: async () => JSON.parse(Buffer.concat(chunks))
        }));
        response.on('error', reject);
      });
      request.on('error', reject);
      request.setTimeout(5000, () => request.destroy(new Error('Approval client timed out.')));
      request.end(payload);
    });
  }
  async function call(path, body, method, access = 'owner', signal) {
    if (access === 'second-client') return secondClient(path, body, method);
    const headers = { 'Content-Type': 'application/json' };
    if (access === 'owner') headers['X-API-Key'] = token;
    return fetch(gateway.base + path, { method, headers, body: JSON.stringify(body), signal });
  }
  async function approval(signal) {
    const response = await call('/conversations/messages', { content: [{ type: 'text', text: 'fixture' }] },
      'POST', 'owner', signal);
    const stream = events(response.body);
    for (;;) {
      const item = await stream.next();
      assert.equal(item.done, false);
      if (item.value.event === 'approval-request') {
        assert.equal(item.value.data.status, 'pending');
        assert.equal(item.value.data.tool_call_id, 'call_fixture');
        assert.ok(item.value.data.expires_at);
        assert.equal(executions, 0);
        return { stream, request: item.value.data };
      }
    }
  }
  async function verifyTerminal(stream, expected) {
    let terminal;
    for await (const value of stream) {
      if (value.event === 'approval-result') terminal = value.data;
    }
    assert.equal(terminal?.decision, expected);
    return terminal;
  }
  function decide(request, decision, access = 'second-client', extra = {}) {
    return call(`/approvals/${request.request_id}/decision`, { decision, ...extra }, 'POST', access);
  }
  try {
    gateway = await start(root, token, providerPort);
    const denyRule = await call('/owner/auth/tool-approvals', { tool: 'fixture__lookup_note', decision: 'deny' }, 'PUT');
    assert.equal(denyRule.status, 200);
    const blocked = await call('/conversations/messages', { content: [{ type: 'text', text: 'fixture' }] }, 'POST');
    assert.match(await blocked.text(), /approval_denied/);
    assert.equal(executions, 0);
    const startup = await call('/owner/auth/tool-approvals', { tool: 'fixture__lookup_note', decision: 'prompt' }, 'PUT');
    assert.equal(startup.status, 200);
    assert.equal((await secondClient('/agent-loop/chat', {}, 'POST')).status, 404);

    {
      const { stream, request } = await approval();
      assert.equal((await decide(request, 'approved', 'anonymous')).status, 401);
      assert.equal((await decide(request, 'approved', 'second-client', { decided_by: 'invented-id' })).status, 400);
      await rename(authFile, authFile + '.unavailable');
      try {
        assert.equal((await decide(request, 'approved')).status, 503);
        assert.equal(executions, 0);
      } finally {
        await rename(authFile + '.unavailable', authFile);
      }
      const allowed = await decide(request, 'approved');
      assert.equal(allowed.status, 200);
      const decision = await allowed.json();
      assert.equal(decision.decided_by, 'local-owner');
      assert.equal(decision.correlation_id, request.correlation_id);
      assert.deepEqual(await (await decide(request, 'approved')).json(), decision);
      assert.equal((await decide(request, 'denied')).status, 409);
      const { _event_type, ...terminal } = await verifyTerminal(stream, 'approved');
      assert.equal(_event_type, 'approval-result');
      assert.deepEqual(terminal, decision);
      assert.equal(executions, 1);
      await stop(gateway.child);
      gateway = await start(root, token, providerPort);
      assert.deepEqual(await (await decide(request, 'approved')).json(), decision);
      assert.equal(executions, 1);
    }
    executions = 0;
    for (const expected of ['denied', 'cancelled', 'expired']) {
      const { stream, request } = await approval();
      if (expected !== 'expired') assert.equal((await decide(request, expected)).status, 200);
      await verifyTerminal(stream, expected);
      assert.equal((await decide(request, 'approved')).status, 409);
      assert.equal(executions, 0);
    }
    const started = new Promise(resolve => { activeToolStart = resolve; });
    const closed = new Promise(resolve => { activeToolClose = resolve; });
    const priorContinuations = continuationRequests;
    const { stream, request } = await approval();
    assert.equal((await decide(request, 'approved')).status, 200);
    await started;
    assert.equal((await call('/owner/auth/revoke', { actor_id: 'local-owner', confirm: true }, 'POST')).status, 200);
    await closed;
    const remaining = [];
    for await (const event of stream) remaining.push(event);
    assert.ok(remaining.some(({ event, data }) => event === 'error' && data.code === 'auth_error'));
    assert.ok(!remaining.some(({ event }) => event === 'done'));
    assert.equal(continuationRequests, priorContinuations);
    assert.equal((await decide(request, 'approved')).status, 401);
  } finally {
    await stop(gateway?.child);
    provider.closeAllConnections();
    await new Promise(resolve => provider.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});
