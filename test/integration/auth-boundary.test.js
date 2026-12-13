const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { mkdtemp, rename, rm } = require('node:fs/promises');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const clientFetch = globalThis.fetch;
require('../../scripts/ts-require.js').installTypeScriptRequire();
const { openAuditStore } = require('../../src/auth/audit.ts');
const { createAuthMiddleware } = require('../../src/auth/middleware.ts');
const { createAuthProvider } = require('../../src/auth/provider.ts');
const { createOpenAICompatibleAdapter } = require('../../src/adapters/openai-compatible.ts');
const { createAgentLoopChatHandler } = require('../../src/agent-loop/index.ts');
const { createToolExecutor } = require('../../src/agent-loop/tool-executor.ts');
const { createGatewayRoutes } = require('../../src/gateway/routes.ts');
const { createGatewayConversationStore } = require('../../src/gateway/conversation-store.ts');
const { createMemoryTools } = require('../../src/memory/tools.ts');
const { withAuditContext } = require('../../src/types/audit.ts');

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

async function close(server) {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}

test('live scoped actor revocation stops only its provider connection and Auth outage blocks tools', { timeout: 15000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'paa-auth-live-'));
  const held = new Map();
  const disconnected = new Set();
  let toolCalls = 0;
  let providerCalls = 0;
  const provider = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks));
    providerCalls++;
    const last = payload.messages.at(-1);
    const label = typeof last.content === 'string' ? last.content : last.content[0].text;
    const frame = choice => `data: ${JSON.stringify({ choices: [choice] })}\n\n`;
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (last.role === 'tool') {
      return response.end(frame({ delta: { content: 'tool ran' }, finish_reason: 'stop' }));
    }
    response.once('close', () => disconnected.add(label));
    held.set(label, {
      finish: () => response.end(frame({ delta: { content: 'finished' }, finish_reason: 'stop' })),
      runTool: () => response.end(frame({ delta: { tool_calls: [{ id: 'tool-call',
        function: { name: 'probe', arguments: '{}' } }] }, finish_reason: 'tool_calls' })),
      closed: once(response, 'close')
    });
    response.write(frame({ delta: { content: `held ${label}` } }));
  });
  let gateway;
  try {
    const providerURL = await listen(provider);
    const authRoot = join(root, 'auth-state');
    const audit = await openAuditStore(authRoot);
    const ownerToken = randomUUID();
    const serviceToken = randomUUID();
    const limitedToken = randomUUID();
    const authority = await createAuthProvider({ state_root: authRoot, seed_actors: [
      { actor_id: 'owner', token: ownerToken, permissions: ['*'] },
      { actor_id: 'live-service', token: serviceToken, permissions: ['conversation:write', 'fixture-tool:execute'] },
      { actor_id: 'ungranted-service', token: limitedToken, permissions: [] }
    ] });
    const authenticate = createAuthMiddleware({ provider: authority, default_protected: true });
    const model = createOpenAICompatibleAdapter({ provider_profiles: {
      local: { base_url: providerURL, model_context_limits: { fixture: 8192 } }
    } });
    const tools = [{ name: 'probe', source: 'internal', description: 'Run a harmless fixture counter', parameters: { type: 'object' } }];
    const authorizeTurn = async context => authority.authorizeContext(context, { resource: 'conversation', action: 'write' })
      .catch(error => { if (error.error_code === 'auth_unavailable') return false; throw error; });
    const handler = createAgentLoopChatHandler({ model_adapter: model,
      verify_auth_context: authority.verifyContext, authorize_turn: authorizeTurn,
      load_tools: async (_signal, context) => ({ tools, tool_executor: createToolExecutor({ tools,
        allowed_tool_sources: ['internal'], handlers: { probe: () => { toolCalls++; return 'ran'; } },
        authorize: () => authority.authorizeContext(context, { resource: 'fixture-tool', action: 'execute' })
      }) })
    });
    const memory = await createMemoryTools({ memory_root: join(root, 'memory') });
    const store = createGatewayConversationStore({ memory });
    const routes = createGatewayRoutes({ conversation_store: store, require_auth_context: true,
      agent_loop_handler: handler, current_model: () => 'fixture', current_provider: () => 'local' });
    // This trusted test mount exposes only new turns to the scoped fixture actor.
    gateway = createServer((request, response) => {
      const scope = { actor_id: 'system', correlation_id: randomUUID(), write: audit.write };
      void withAuditContext(scope, async () => {
        try {
          const isTurn = request.method === 'POST' && request.url === '/conversations/messages';
          const action = isTurn ? { resource: 'conversation', action: 'write' } : { resource: 'auth', action: 'manage' };
          const authorized = await authenticate({ headers: request.headers, correlation_id: scope.correlation_id }, action);
          scope.actor_id = authorized.actor.actor_id;
          if (request.method === 'POST' && request.url === '/owner/auth/revoke') {
            assert.equal(await authority.revoke('live-service', authorized.actor), true);
            return response.writeHead(200).end('{}');
          }
          if (!isTurn) return response.writeHead(404).end();
          const chunks = [];
          for await (const chunk of request) chunks.push(chunk);
          const authContext = authorized.request.auth_context;
          const authSignal = authority.contextSignal(authContext);
          const result = await routes.handle({ method: request.method, path: request.url,
            headers: authorized.request.headers, body: JSON.parse(Buffer.concat(chunks)),
            auth_context: authContext, auth_signal: authSignal, signal: authSignal });
          response.writeHead(result.status, result.headers);
          if (!result.stream) return response.end(JSON.stringify(result.body));
          for await (const event of result.stream) response.write(`event: ${event.event}\ndata: ${JSON.stringify(event.data)}\n\n`);
          response.end();
        } catch (error) {
          if (!response.headersSent) response.writeHead(error.status_code || 500);
          response.end(JSON.stringify({ code: error.error_code || 'fixture_failure' }));
        }
      });
    });
    const uri = await listen(gateway);
    const call = (token, route, body) => clientFetch(uri + route, { method: 'POST', signal: AbortSignal.timeout(8000),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const start = (token, label) => call(token, '/conversations/messages', { content: [{ type: 'text', text: label }] });
    async function readOpening(response) {
      assert.equal(response.status, 200);
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let opening = '';
      while (!opening.includes('event: text-delta')) {
        const next = await reader.read();
        assert.equal(next.done, false, opening);
        opening += next.value;
      }
      return async () => {
        for (let next = await reader.read(); !next.done; next = await reader.read()) opening += next.value;
        return opening;
      };
    }

    assert.equal((await start(limitedToken, 'ungranted')).status, 403);
    assert.equal(providerCalls, 0);
    const granted = await start(serviceToken, 'service before outage');
    const collectGranted = await readOpening(granted);
    held.get('service before outage').runTool();
    assert.match(await collectGranted(), /event: done/);
    assert.equal(toolCalls, 1);

    const outage = await start(serviceToken, 'service during outage');
    const collectOutage = await readOpening(outage);
    const stateFile = join(authRoot, 'auth', 'state.json');
    await rename(stateFile, stateFile + '.unavailable');
    try {
      const inaccessible = await start(serviceToken, 'outage request');
      assert.equal(inaccessible.status, 503);
      assert.equal((await inaccessible.json()).code, 'auth_unavailable');
      held.get('service during outage').runTool();
      const stream = await collectOutage();
      assert.match(stream, /auth_unavailable|auth_error/);
      assert.doesNotMatch(stream, /event: done|tool ran/);
      assert.equal(toolCalls, 1);
    } finally {
      await rename(stateFile + '.unavailable', stateFile);
    }

    const running = await start(serviceToken, 'revoked actor');
    const collectRunning = await readOpening(running);
    const unaffected = await start(ownerToken, 'other actor');
    const collectUnaffected = await readOpening(unaffected);
    assert.equal((await call(ownerToken, '/owner/auth/revoke', {})).status, 200);
    const cancelled = await collectRunning();
    assert.match(cancelled, /auth_error/);
    assert.doesNotMatch(cancelled, /event: done/);
    await held.get('revoked actor').closed;
    assert.ok(disconnected.has('revoked actor'));
    assert.ok(!disconnected.has('other actor'));
    held.get('other actor').finish();
    assert.match(await collectUnaffected(), /event: done/);
    assert.equal((await start(serviceToken, 'rejected retry')).status, 401);
    const saved = await store.getConversationDetail(running.headers.get('x-conversation-id'));
    assert.deepEqual(saved.messages.map(message => message.role), ['user']);
    const events = await audit.export();
    assert.ok(events.some(event => event.event === 'identity.revoked' && event.resource === 'live-service'));
    const stopped = events.find(event => event.actor_id === 'live-service' && event.event === 'gateway.turn_cancelled');
    assert.ok(stopped?.correlation_id);
    assert.ok(events.some(event => event.actor_id === 'live-service' && event.correlation_id === stopped.correlation_id &&
      ['loop.cancellation_requested', 'loop.cancelled'].includes(event.event)));
  } finally {
    if (gateway) await close(gateway);
    await close(provider);
    await rm(root, { recursive: true, force: true });
  }
});
