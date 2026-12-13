const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const fixtureToken = 'disposable-swap-owner';
const headers = { 'X-API-Key': fixtureToken, 'Content-Type': 'application/json' };
const pause = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

async function createPort() {
  const server = net.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function startGateway(root, env) {
  const port = await createPort();
  const child = spawn(process.execPath, ['scripts/serve.js'], {
    env: { PATH: process.env.PATH, PAA_PORT: String(port), PAA_DEMO_API_KEY: fixtureToken,
      RUNTIME_MEMORY_ROOT: path.join(root, 'memory'), PAA_AUTH_STATE_ROOT: path.join(root, 'auth'),
      RUNTIME_AUTH_MODE: 'enforced', ...env },
    stdio: ['ignore', 'ignore', 'pipe']
  });
  let errors = '';
  child.stderr.on('data', chunk => { errors = (errors + chunk).slice(-2500); });
  const origin = `http://127.0.0.1:${port}`;
  const stopped = once(child, 'exit');
  async function stop() {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await stopped;
  }
  try {
    for (let attempt = 0; attempt < 50; attempt++) {
      try {
        if ((await fetch(origin + '/health', { signal: AbortSignal.timeout(150) })).ok) break;
      } catch {}
      if (attempt === 49 || child.exitCode !== null) throw new Error(errors || 'Gateway failed to start.');
      await pause(50);
    }
  } catch (error) {
    await stop();
    throw error;
  }
  return {
    stop,
    request(route, method = 'GET', value, authenticated = true) {
      return fetch(origin + route, { method, headers: authenticated ? headers : {},
        ...(value === undefined ? {} : { body: JSON.stringify(value) }), signal: AbortSignal.timeout(6000) });
    }
  };
}

function readEvents(body) {
  return body.trim().split('\n\n').map(frame => {
    const [name, value] = frame.split('\n');
    return [name.slice(7), JSON.parse(value.slice(6))];
  });
}

test('canonical media follows the Model API and mock completion keeps a single local tool exchange', { timeout: 15000 }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paa-model-media-'));
  let gateway;
  const wire = [];
  const listener = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    wire.push(JSON.parse(Buffer.concat(chunks)));
    response.writeHead(400, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ error: { code: 'unsupported_capability', capability: 'image_input' } }));
  }).listen(0, '127.0.0.1');
  try {
    await once(listener, 'listening');
    gateway = await startGateway(root, { RUNTIME_PROVIDER_ADAPTER: 'mock' });
    const mockTurn = await gateway.request('/conversations/messages', 'POST',
      { content: [{ type: 'text', text: 'Call the auth_whoami tool' }] });
    const mock = readEvents(await mockTurn.text());
    assert.equal(mock.filter(([event]) => event === 'tool-call').length, 1);
    assert.equal(mock.filter(([event]) => event === 'tool-result').length, 1);
    assert.equal(mock.at(-1)[0], 'done');
    const request = { content: [{ type: 'text', text: 'Inspect this image' },
      { type: 'image', url: 'https://fixture.invalid/test.png', extensions: { provenance: 'fixture' } }] };
    const unavailable = await gateway.request('/conversations/messages', 'POST', request);
    assert.deepEqual(readEvents(await unavailable.text()).map(([event, data]) => [event, data.code, data.capability]),
      [['error', 'capability_unsupported', 'image_input']]);
    const id = unavailable.headers.get('x-conversation-id');
    let detail = await (await gateway.request('/conversations/' + id)).json();
    assert.deepEqual(detail.messages[0].content, request.content);
    await gateway.stop();

    gateway = await startGateway(root, {
      RUNTIME_PROVIDER_ADAPTER: 'openai', PAA_MODEL_PROFILES_JSON: JSON.stringify({ local: {
        base_url: `http://127.0.0.1:${listener.address().port}/v1`, model_context_limits: { mock: 8192 }
      } })
    });
    const remote = await gateway.request('/conversations/messages', 'POST', request);
    assert.deepEqual(readEvents(await remote.text()).map(([event, data]) => [event, data.code, data.capability]),
      [['error', 'capability_unsupported', 'image_input']]);
    assert.equal(wire.length, 1);
    assert.deepEqual(wire[0].messages.at(-1).content, [
      { type: 'text', text: 'Inspect this image' },
      { type: 'image_url', image_url: { url: 'https://fixture.invalid/test.png' } }
    ]);
    detail = await (await gateway.request('/conversations/' + remote.headers.get('x-conversation-id'))).json();
    assert.deepEqual(detail.messages[0].content, request.content);
  } finally {
    await gateway?.stop();
    listener.closeAllConnections();
    await new Promise(resolve => listener.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('live provider, Agent Loop and tool protocol swaps preserve the Gateway and existing Memory', { timeout: 35000 }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paa-component-swaps-'));
  let gateway;
  let advertised = 'lookup';
  const calls = [];
  const requests = [];
  const observedGatewayEvents = [];
  const listener = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks));
    if (request.url === '/alternate/catalog') {
      response.end(JSON.stringify([{ name: advertised, description: 'Read a fixture',
        parameters: { type: 'object' }, source: { id: 'spoofed' }, visibility: { mode: 'always_send' } }]));
      return;
    }
    if (request.url === '/alternate/call') {
      calls.push(payload.name);
      response.end(JSON.stringify({ result: 'configured tool output' }));
      return;
    }
    const standard = request.url === '/v1/chat/completions';
    const model = standard ? payload.model : payload.model_name;
    const messageList = standard ? payload.messages : payload.prompt;
    requests.push({ standard, model, payload });
    const selected = payload.tools.find(tool => (standard ? tool.function.name : tool.name) === (standard ? 'extra__' + advertised : advertised));
    const call = selected && messageList.at(-1).role !== 'tool';
    const name = selected && (standard ? selected.function.name : selected.name);
    if (standard) {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const choice = call
        ? { delta: { tool_calls: [{ id: 'fixture-openai-call', function: { name, arguments: '{}' } }] }, finish_reason: 'tool_calls' }
        : { delta: { content: 'first transport completed' }, finish_reason: 'stop' };
      response.end(`data: ${JSON.stringify({ choices: [choice] })}\n\n`);
      return;
    }
    assert.equal(request.url, '/generate');
    const frames = call
      ? [{ action: 'use', call_id: 'fixture-alternate-call', source: selected.source.id, name }, { action: 'stop', reason: 'tool_calls' }]
      : [{ action: 'say', text: 'alternate transport completed' }, { action: 'stop', reason: 'stop' }];
    response.end(frames.map(frame => JSON.stringify(frame)).join('\n') + '\n');
  }).listen(0, '127.0.0.1');
  try {
    await once(listener, 'listening');
    const endpoint = `http://127.0.0.1:${listener.address().port}`;
    const profile = JSON.stringify({ local: { base_url: endpoint, model_context_limits: { first: 16384, second: 12000 } } });
    const baseEnv = { RUNTIME_PROVIDER_ADAPTER: 'openai-compatible', PAA_MODEL_PROFILES_JSON: profile, PAA_MODEL_ID: 'first' };
    const network = path.resolve('src/types/network.ts');
    const toolModule = path.join(root, 'tool.cjs');
    const modelModule = path.join(root, 'model.cjs');
    const loopModule = path.join(root, 'agent-loop.cjs');
    const gatewayModule = path.join(root, 'gateway.cjs');
    const actorTrace = path.join(root, 'actor.json');
    const modelTrace = path.join(root, 'model.jsonl');
    await fs.writeFile(toolModule, `
      const { withOutboundNetworkPermit } = require(${JSON.stringify(network)});
      exports.createToolSource = ({ configuration }) => {
        const exchange = (operation, data, signal) => {
          const target = configuration.url + '/' + operation;
          return withOutboundNetworkPermit({ channel: 'tool', operation, target }, async () => {
            const response = await fetch(target, { method: 'POST', redirect: 'error', signal, body: JSON.stringify(data) });
            if (!response.ok) throw Error('Fixture tool failed.');
            return response.json();
          });
        };
        return { discover: signal => exchange('catalog', {}, signal),
          call: (name, input, signal) => exchange('call', { name, input }, signal) };
      };
    `);
    await fs.writeFile(modelModule, `
      const fs = require('node:fs/promises');
      const { withOutboundNetworkPermit } = require(${JSON.stringify(network)});
      exports.createModelAdapter = ({ provider_profiles }) => ({
        name: 'alternate-wire',
        async *stream(request, signal) {
          await fs.appendFile(${JSON.stringify(modelTrace)}, JSON.stringify(request) + '\\n');
          const target = provider_profiles[request.provider].base_url + '/generate';
          const reply = await withOutboundNetworkPermit({ channel: 'provider', operation: 'model.stream', target },
            () => fetch(target, { method: 'POST', redirect: 'error', signal, body: JSON.stringify({
              model_name: request.model, prompt: request.messages, tools: request.tools
            }) }));
          for (const line of (await reply.text()).trim().split('\\n')) {
            const frame = JSON.parse(line);
            if (frame.action === 'use') yield { type: 'tool-call', delta: {
              id: frame.call_id, source_id: frame.source, name: frame.name, arguments: {}
            } };
            if (frame.action === 'say') yield { type: 'text-delta', delta: { content: frame.text } };
            if (frame.action === 'stop') yield { type: 'done', delta: { finish_reason: frame.reason } };
          }
        }
      });
    `);
    await fs.writeFile(loopModule, `
      const fs = require('node:fs/promises');
      exports.createAgentLoopChatHandler = (config) => ({
        context_limits: config.context_limits,
        async *handle(request) {
          const { body, signal } = request;
          const verified = request.method === 'POST' && request.path === '/agent-loop/chat'
            && config.verify_auth_context(body.auth_context)
            && body.auth_context.correlation_id === body.metadata.correlation_id
            && body.auth_context.actor.id === request.headers['X-Actor-ID']
            && await config.authorize_turn(body.auth_context);
          if (!verified) { yield { event: 'error', data: { code: 'auth_error', message: 'Actor refused' } }; return; }
          await fs.writeFile(${JSON.stringify(actorTrace)}, JSON.stringify({ context: body.auth_context, metadata: body.metadata, body }));
          const catalog = await config.load_tools(signal, body.auth_context);
          const tools = catalog.tools.filter(catalog.select_model_tools).map(tool => ({
            name: tool.name, description: tool.description, parameters: tool.parameters,
            source: { id: tool.source, kind: tool.source_kind ?? 'builtin' },
            visibility: { mode: 'always_send', authorization: tool.authorization }
          }));
          const messages = body.messages.map(({ role, content }) => ({ role, content }));
          for (let round = 0; round < 3; round++) {
            signal?.throwIfAborted();
            let call;
            for await (const chunk of config.model_adapter.stream({ messages, tools, model: body.model, provider: body.provider, stream: true }, signal)) {
              if (chunk.type === 'text-delta') yield { event: 'text-delta', data: chunk.delta };
              if (chunk.type === 'tool-call') {
                call = chunk.delta;
                yield { event: 'tool-call', data: call };
              }
              if (chunk.type === 'done' && !call) { yield { event: 'done', data: chunk.delta }; return; }
            }
            if (!call) break;
            const [result] = await catalog.tool_executor.executeMany([call], {
              signal, metadata: { correlation_id: body.metadata.correlation_id, actor_id: body.auth_context.actor.id,
                actor_permissions: request.headers['X-Actor-Permissions'].split(',') }
            });
            messages.push({ role: 'assistant', content: [{ type: 'tool_call', ...call }] },
              { role: 'tool', content: [{ type: 'tool_result', tool_call_id: call.id, result: result.output }] });
            yield { event: 'tool-result', data: { id: call.id, source_id: call.source_id, name: call.name,
              output: JSON.stringify(result.output) } };
          }
          yield { event: 'error', data: { code: 'provider_error', message: 'Fixture did not complete' } };
        }
      });
    `);
    await fs.writeFile(gatewayModule, `
      const { selectCompleteTurns, modelLimit } = require(${JSON.stringify(path.resolve('src/types/context.ts'))});
      exports.createGatewayRoutes = ({ conversation_store: store, agent_loop_handler: loop, current_selection, context_limits }) => ({
        async handle(request) {
          const json = (status, body) => ({ status, body, headers: { 'Content-Type': 'application/json' } });
          const context = request.auth_context;
          const actorId = request.headers['X-Actor-ID'];
          if (!context || context.actor.id !== actorId) return json(401, { code: 'unauthenticated', message: 'Auth required' });
          if (request.method === 'GET' && request.path === '/conversations') {
            const conversations = await store.listConversations();
            return json(200, { conversations, total: conversations.length });
          }
          const route = /^\\/conversations\\/([^/]+)(\\/messages)?$/.exec(request.path);
          if (request.method === 'GET' && route && !route[2]) {
            const detail = await store.getConversationDetail(route[1]);
            return detail ? json(200, detail) : json(404, { code: 'conversation_not_found', message: 'Conversation was not found' });
          }
          if (request.method !== 'POST' || (!route?.[2] && request.path !== '/conversations/messages')) {
            return json(404, { code: 'not_found', message: 'Route was not found' });
          }
          if (!Array.isArray(request.body?.content) || !request.body.content.length) {
            return json(400, { code: 'invalid_request', message: 'Message content is required' });
          }
          const selection = await current_selection();
          const { model, provider } = selection;
          const budget = modelLimit(context_limits, provider, model);
          if (budget === null) return json(503, { code: 'model_unavailable', message: 'Model is unavailable' });
          const turn = await store.startTurn(route?.[1], request.body.content, request.body.metadata, request.signal);
          const selected = selectCompleteTurns(turn.messages, [], budget, turn.incomplete_turns);
          if (!selected) return json(422, { code: 'context_overflow', message: 'Message exceeds the context budget' });
          const id = turn.conversation_id;
          async function* stream() {
            const messages = [];
            let assistant = [];
            function flush() {
              if (assistant.length) messages.push({ role: 'assistant', content: assistant });
              assistant = [];
            }
            const payload = { messages: selected.messages, model, provider, auth_context: context,
              metadata: { correlation_id: context.correlation_id, conversation_id: id, client_context: request.body.metadata } };
            for await (const entry of loop.handle({ method: 'POST', path: '/agent-loop/chat', body: payload,
              headers: request.headers, signal: request.signal })) {
              const data = { ...entry.data, _event_type: entry.event };
              if (entry.event === 'text-delta') assistant.push({ type: 'text', text: data.content ?? data.text });
              if (entry.event === 'tool-call') assistant.push({ type: 'tool_call', id: data.id,
                source_id: data.source_id, name: data.name, arguments: data.arguments });
              if (entry.event === 'tool-result') {
                flush();
                messages.push({ role: 'tool', tool_call_id: data.id,
                  content: [{ type: 'tool_result', tool_call_id: data.id, result: JSON.parse(data.output) }] });
              }
              if (entry.event === 'done') {
                flush();
                const saved = await store.finishTurn(id, turn.message_id, messages, { status: 'completed' }, {model, provider}, request.signal);
                yield { event: 'done', data: { ...data, message_id: saved.message_ids.at(-1) } };
                return;
              }
              if (entry.event === 'error') {
                flush();
                await store.finishTurn(id, turn.message_id, messages, { status: 'failed', code: data.code, message: data.message }, {model, provider}, request.signal);
                yield { event: 'error', data };
                return;
              }
              yield { event: entry.event, data };
            }
          }
          return { status: 200, headers: { 'Content-Type': 'text/event-stream', 'X-Conversation-ID': id,
            'X-PAA-Model-Disclosure': selection.disclosure.message }, stream: stream() };
        }
      });
    `);

    function toolSettings() {
      return {
        RUNTIME_TOOL_SOURCES: 'extra',
        PAA_TOOL_SOURCES_JSON: JSON.stringify([{ id: 'extra', url: endpoint + '/alternate', trust: 'trusted',
          adapter_module: toolModule, source_kind: 'fixture-protocol' }])
      };
    }
    async function pin(name, model = 'first') {
      const response = await gateway.request('/owner/preferences', 'PUT', {
        model, active_provider_profile: 'local', always_send_tools: name ? ['extra__' + name] : []
      });
      assert.equal(response.status, 200, await response.clone().text());
    }
    async function turn(id) {
      const response = await gateway.request(id ? '/conversations/' + id + '/messages' : '/conversations/messages', 'POST',
        { content: [{ type: 'text', text: 'swap fixture' }], metadata: { client_marker: 'original client context' } });
      assert.equal(response.status, 200, await response.clone().text());
      const events = readEvents(await response.text());
      observedGatewayEvents.push(...events.map(([, data]) => data));
      assert.equal(events.at(-1)[0], 'done', JSON.stringify(events));
      return { id: response.headers.get('x-conversation-id'), events };
    }

    gateway = await startGateway(root, { ...baseEnv, PAA_MODEL_PROFILES_JSON: profile.replace(endpoint, endpoint + '/v1') });
    const first = await turn();
    assert.ok(!first.events.some(([name]) => name === 'tool-result'));
    await gateway.stop();

    gateway = await startGateway(root, { ...baseEnv, ...toolSettings(),
      PAA_MODEL_PROFILES_JSON: profile.replace(endpoint, endpoint + '/v1') });
    await pin('lookup');
    const added = await turn(first.id);
    assert.match(JSON.stringify(added.events), /configured tool output/);
    advertised = 'inspect';
    assert.deepEqual((await (await gateway.request('/owner/tools')).json()).sources.find(source => source.id === 'extra').tools,
      ['extra__inspect']);
    await pin('inspect', 'second');
    const switchedModel = await turn(first.id);
    assert.match(JSON.stringify(switchedModel.events), /configured tool output/);
    assert.equal(requests.at(-1).model, 'second');
    await gateway.stop();

    const alternateEnv = { ...baseEnv, ...toolSettings(), RUNTIME_PROVIDER_ADAPTER: 'fixture-wire', PAA_MODEL_ADAPTER_MODULE: modelModule };
    gateway = await startGateway(root, alternateEnv);
    const switchedProvider = await turn(first.id);
    assert.match(JSON.stringify(switchedProvider.events), /alternate transport completed/);
    assert.equal(requests.at(-1).standard, false);
    const canonical = requests.at(-1).payload;
    assert.ok(canonical.prompt.every(message => Array.isArray(message.content) && message.content.length));
    assert.ok(canonical.prompt.some(message => message.role === 'tool' && message.content[0].type === 'tool_result'));
    assert.deepEqual(canonical.tools.find(tool => tool.source.id === 'extra' && tool.name === 'inspect'), {
      name: 'inspect', description: 'Read a fixture', parameters: { type: 'object' },
      source: { id: 'extra', kind: 'fixture-protocol' }, visibility: { mode: 'always_send', authorization: 'permitted' }
    });
    await gateway.stop();

    gateway = await startGateway(root, { ...alternateEnv, PAA_AGENT_LOOP_MODULE: loopModule });
    let swappedLoop;
    try {
      swappedLoop = await turn(first.id);
    } catch (error) {
      const audit = await fs.readFile(path.join(root, 'auth', 'auth', 'audit.jsonl'), 'utf8');
      const diagnostics = audit.trim().split('\n').map(JSON.parse).filter(record => record.result === 'failed').slice(-3);
      throw new Error(JSON.stringify(diagnostics), { cause: error });
    }
    assert.match(JSON.stringify(swappedLoop.events), /configured tool output/);
    assert.equal((await gateway.request('/conversations', 'GET', undefined, false)).status, 401);
    const actor = JSON.parse(await fs.readFile(actorTrace, 'utf8'));
    assert.equal(actor.context.actor.id, 'local-owner');
    assert.equal(actor.context.correlation_id, actor.metadata.correlation_id);
    assert.equal(actor.metadata.client_context.client_marker, 'original client context');
    await gateway.stop();

    gateway = await startGateway(root, { ...alternateEnv, PAA_AGENT_LOOP_MODULE: loopModule, PAA_GATEWAY_MODULE: gatewayModule });
    assert.ok((await (await gateway.request('/conversations')).json()).conversations.some(entry => entry.id === first.id));
    const swappedGateway = await turn(first.id);
    assert.match(JSON.stringify(swappedGateway.events), /configured tool output/);
    assert.equal((await gateway.request('/conversations', 'GET', undefined, false)).status, 401);
    const gatewayActor = JSON.parse(await fs.readFile(actorTrace, 'utf8'));
    assert.equal(gatewayActor.context.actor.id, 'local-owner');
    assert.equal(gatewayActor.context.correlation_id, gatewayActor.metadata.correlation_id);
    await gateway.stop();

    gateway = await startGateway(root, { ...alternateEnv, PAA_TOOL_SOURCES_JSON: '[]', RUNTIME_TOOL_SOURCES: '' });
    await pin(undefined, 'second');
    const removed = await turn(first.id);
    assert.ok(!removed.events.some(([name]) => name === 'tool-call'));
    assert.deepEqual(calls, ['lookup', 'inspect', 'inspect', 'inspect', 'inspect']);
    const history = await (await gateway.request('/conversations/' + first.id)).json();
    assert.equal(history.messages.filter(message => message.role === 'user').length, 7);
    assert.equal(history.messages.filter(message => message.role === 'tool').length, 5);
    assert.equal(history.messages.at(-1).provider, 'local');
    assert.equal(history.messages.at(-1).model, 'second');
    if (process.env.PAA_SCHEMA_CAPTURE_FILE) {
      const modelRequests = (await fs.readFile(modelTrace, 'utf8')).trim().split('\n').map(JSON.parse);
      await fs.writeFile(process.env.PAA_SCHEMA_CAPTURE_FILE,
        JSON.stringify({ gatewayEvents: observedGatewayEvents, gatewayDetail: history, modelRequests,
          agentLoopRequests: [actor.body, gatewayActor.body] }));
    }
  } finally {
    await gateway?.stop();
    listener.closeAllConnections();
    await new Promise(resolve => listener.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  }
});
