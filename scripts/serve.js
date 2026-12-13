#!/usr/bin/env node
const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { installTypeScriptRequire } = require('./ts-require.js');
installTypeScriptRequire();

const { loadStarterRuntime } = require('./starter-runtime.js');
const { getBootstrapPrompt } = require('./product-defaults.js');
const { loadLocalFactory, loadRuntimeFactory } = require('./runtime-factory.js');
const { loadModelAdapter } = require('../src/adapters/loader.ts');
const { openAICompletionEndpoint } = require('../src/adapters/openai-compatible.ts');
const { createAgentLoopChatHandler } = require('../src/agent-loop/index.ts');
const { createToolExecutor } = require('../src/agent-loop/tool-executor.ts');
const { createApprovalGate } = require('../src/types/approval.ts');
const { createIsolatedMcpSource } = require('../src/adapters/isolated-mcp-source.ts');
const { createMcpToolSource } = require('../src/adapters/mcp-tool-source.ts');
const { createMemoryTools, MemoryVersionNotFoundError } = require('../src/memory/tools.ts');
const { createGatewayConversationStore } = require('../src/gateway/conversation-store.ts');
const { createGatewayRoutes } = require('../src/gateway/routes.ts');
const { createAuthProvider } = require('../src/auth/provider.ts');
const { createAuthMiddleware } = require('../src/auth/middleware.ts');
const { createAuthTools } = require('../src/auth/tools.ts');
const { createToolApprovals } = require('../src/auth/approvals.ts');
const { createPortableAuthArchive } = require('../src/auth/portable.ts');
const { openAuditStore } = require('../src/auth/audit.ts');
const { createGrantAuthority, GrantError } = require('../src/auth/grants.ts');
const { openCredentialVault, exportProtectedVault, verifyEnvironmentBindings } = require('../src/auth/vault.ts');
const { AuditUnavailableError, emitAuditLog, withAuditContext } = require('../src/types/audit.ts');
const { installOutboundNetworkGuard, isLoopbackHost, requireProtectedEndpoint } = require('../src/types/network.ts');
const { combineAbortSignals } = require('../src/types/cancellation.ts');
const { parseMemoryJson, stringifyMemoryJson } = require('../src/types/json.ts');
const { ownerToken, resolvedLocation, contains } = require('./owner-token.js');

const MAX_REQUEST_BYTES = 1024 * 1024;
const MAX_DRAIN_BYTES = 4 * 1024 * 1024;
const OWNER_ACTOR_ID = 'local-owner';
const validSkillKey = key => typeof key === 'string' && key.length <= 200 &&
  /^skills\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(key);

function sendJson(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(stringifyMemoryJson(value));
}

async function withToolTimeout(signal, operation) {
  signal?.throwIfAborted();
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  const timer = setTimeout(() => controller.abort(new Error('MCP operation timed out.')), 20_000);
  signal?.addEventListener('abort', abort, { once: true });
  try {
    return await operation(controller.signal);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

async function main() {
  const runtime = loadStarterRuntime();
  if (runtime.auth_mode !== 'enforced') throw new Error('The HTTP starter requires enforced Auth.');
  const authRoot = process.env.PAA_AUTH_STATE_ROOT || `${runtime.memory_root}-auth`;
  const memoryDirectory = resolvedLocation(runtime.memory_root);
  const authDirectory = resolvedLocation(authRoot);
  if (contains(memoryDirectory, authDirectory) || contains(authDirectory, memoryDirectory)) {
    throw new Error('Memory and Auth must use separate directories.');
  }
  const credentialFiles = [process.env.PAA_OWNER_TOKEN_FILE, process.env.PAA_TLS_KEY_FILE].filter(Boolean)
    .map(resolvedLocation);
  if (credentialFiles.some(file => contains(memoryDirectory, file))) {
    throw new Error('Keep private credential files outside Memory.');
  }
  const token = ownerToken();
  const vault = process.env.PAA_VAULT_PASSPHRASE
    ? await openCredentialVault(authRoot, process.env.PAA_VAULT_PASSPHRASE) : undefined;
  const host = process.env.PAA_HOST || '127.0.0.1';
  const port = Number(process.env.PAA_PORT || '8000');
  const certificate = process.env.PAA_TLS_CERT_FILE;
  const privateKey = process.env.PAA_TLS_KEY_FILE;
  if (Boolean(certificate) !== Boolean(privateKey) || (!certificate && !isLoopbackHost(host))) {
    throw new Error('Set PAA_TLS_CERT_FILE and PAA_TLS_KEY_FILE for a Gateway that binds outside loopback.');
  }
  const openAICompatible = ['openai-compatible', 'openai'].includes(runtime.provider_adapter);
  const customModelAdapter = process.env.PAA_MODEL_ADAPTER_MODULE !== undefined;
  if (!customModelAdapter && !openAICompatible && !['local', 'mock'].includes(runtime.provider_adapter)) {
    throw new Error('Unsupported provider adapter. Configure an installed adapter.');
  }
  const external = openAICompatible || customModelAdapter;
  let profiles;
  if (external) {
    if (process.env.PAA_ADAPTER_CONFIG_FILE) {
      profiles = JSON.parse(fs.readFileSync(process.env.PAA_ADAPTER_CONFIG_FILE, 'utf8')).provider_profiles;
    } else if (process.env.PAA_MODEL_PROFILES_JSON) {
      profiles = JSON.parse(process.env.PAA_MODEL_PROFILES_JSON);
    } else if (process.env.PAA_MODEL_API_BASE_URL && process.env.PAA_MODEL_ID && process.env.PAA_MODEL_CONTEXT_LIMIT) {
      profiles = { local: { base_url: process.env.PAA_MODEL_API_BASE_URL, api_key_env: 'PAA_MODEL_API_KEY',
        model_context_limits: { [process.env.PAA_MODEL_ID]: Number(process.env.PAA_MODEL_CONTEXT_LIMIT) } } };
    }
    if (!profiles || !Object.keys(profiles).length) throw new Error('The configured model adapter requires provider profiles.');
    for (const profile of Object.values(profiles)) {
      requireProtectedEndpoint(profile.base_url);
      if (profile.processing_location !== undefined && !['local', 'remote'].includes(profile.processing_location)) {
        throw new Error('Model processing_location must be local or remote.');
      }
      if (profile.processing_location === 'local' && !isLoopbackHost(new URL(profile.base_url).hostname)) {
        throw new Error('A non-loopback model endpoint cannot be disclosed as local.');
      }
    }
    if (customModelAdapter && Object.values(profiles).some(profile => profile.api_key_env)) {
      throw new Error('Custom model adapters use vault credentials with an explicit destination and purpose.');
    }
    await verifyEnvironmentBindings(authRoot, Object.entries(profiles)
      .filter(([, profile]) => profile.api_key_env)
      .map(([service, profile]) => ({ variable: profile.api_key_env, binding: {
        service, destination: openAICompletionEndpoint(profile.base_url), purpose: 'model.chat'
      } })));
  }
  const modelAdapterConfig = {
    runtime,
    ...(external ? {
      openai_compatible: { provider_profiles: profiles, resolve_credential: vault?.resolve }
    } : {})
  };
  installOutboundNetworkGuard();
  const modelAdapter = customModelAdapter
    ? await loadRuntimeFactory('PAA_MODEL_ADAPTER_MODULE', 'createModelAdapter')({
      runtime, provider_profiles: profiles, resolve_credential: vault?.resolve
    })
    : loadModelAdapter(modelAdapterConfig);
  if (typeof modelAdapter?.stream !== 'function') throw new Error('Model adapter needs to provide a streaming handler.');
  const auditStore = await openAuditStore(authRoot);
  const authProvider = await loadRuntimeFactory('PAA_AUTH_MODULE', 'createAuthProvider', createAuthProvider)({
    state_root: authRoot,
    auth_mode: runtime.auth_mode,
    owner_actor_id: OWNER_ACTOR_ID,
    seed_actors: [{ actor_id: OWNER_ACTOR_ID, token, permissions: ['*'] }],
    export_audit_records: auditStore.export,
    approval_rules: [
      ...['memory.write', 'memory.edit', 'memory.delete'].flatMap(action =>
        ['conversations/*', 'preferences'].map(target => ({ action, target, decision: 'allow' }))),
      { action: 'memory.restore', target: '*', decision: 'allow' },
      { action: 'memory.purge', target: '*', decision: 'allow' },
      { action: 'tool.execute.write', target: '*', decision: 'deny' }
    ]
  });
  const authTools = createAuthTools(authProvider);
  const toolApprovals = createToolApprovals({
    state_root: authRoot,
    authorize: context => authProvider.authorizeContext(context, { resource: 'approval', action: 'decide' }),
    ttl_ms: process.env.PAA_APPROVAL_TIMEOUT_MS ? Number(process.env.PAA_APPROVAL_TIMEOUT_MS) : undefined
  });
  const memory = await loadRuntimeFactory('PAA_MEMORY_MODULE', 'createMemoryTools', createMemoryTools)({
    memory_root: runtime.memory_root,
    approvals: { decide: authProvider.decideApproval } });
  const grants = await createGrantAuthority(authRoot, memory.read, async id =>
    id === OWNER_ACTOR_ID || (await authTools.auth_export()).actors.some(actor => actor.actor_id === id));
  const exportOwnerAuth = async () => ({ ...await authTools.auth_export(), portable_grants: await grants.export() });
  const portableAuth = createPortableAuthArchive(authRoot);
  const exportPortableAuth = async () => portableAuth.export(await authTools.auth_export(), await grants.export());
  const configuredSelections = external
    ? Object.entries(profiles).flatMap(([provider, profile]) =>
      Object.keys(profile.model_context_limits).map(model => ({ provider, model })))
    : [{ provider: 'local', model: 'mock' }];
  const defaults = configuredSelections.filter(({ provider, model }) =>
    (!process.env.PAA_DEFAULT_PROVIDER || process.env.PAA_DEFAULT_PROVIDER === provider) &&
    (!process.env.PAA_MODEL_ID || process.env.PAA_MODEL_ID === model));
  if (defaults.length === 1 && !(await memory.read('preferences'))) {
    const { model, provider } = defaults[0];
    await memory.write('preferences', { model, active_provider_profile: provider }, null);
  }
  const bootstrapPrompt = await getBootstrapPrompt(memory, process.env.PAA_MEMORY_ENTRY_POINT);
  function describeSelection(model, provider) {
    const profile = external ? Object.hasOwn(profiles, provider) && profiles[provider] : undefined;
    if (!model.trim() || !provider.trim() ||
        (external ? !profile || !Object.hasOwn(profile.model_context_limits, model)
          : model !== 'mock' || provider !== 'local')) {
      return { model, provider, unavailable: true };
    }
    const destination = profile ? new URL(profile.base_url).origin : 'in-process';
    const location = profile
      ? profile.processing_location ?? (isLoopbackHost(new URL(destination).hostname) ? 'local' : 'remote')
      : 'local';
    const endpoint = !profile ? destination
      : customModelAdapter ? profile.base_url : openAICompletionEndpoint(profile.base_url);
    const selection_id = createHash('sha256').update(JSON.stringify([model, provider, endpoint, location])).digest('hex');
    const message = `The model runs ${location === 'local' ? 'on the Gateway device' : 'on another machine'} (endpoint: ${endpoint}). It sees the data sent to it, including your current message, selected history, and any tool results used in the turn.`;
    return { model, provider, selection_id, disclosure: { destination, endpoint, location, message } };
  }
  async function currentSelection() {
    const { value } = await memory.read('preferences') ?? {};
    const model = typeof value?.model === 'string' ? value.model : '';
    const provider = typeof value?.active_provider_profile === 'string' ? value.active_provider_profile : '';
    return describeSelection(model, provider);
  }
  // The starter also discloses its active selection before accepting requests.
  const initialSelection = await currentSelection();

  const store = createGatewayConversationStore({ memory });
  const sourceConfig = JSON.parse(process.env.PAA_TOOL_SOURCES_JSON ?? process.env.PAA_MCP_SOURCES_JSON ?? '[]');
  if (!Array.isArray(sourceConfig)) throw new Error('Tool source configuration must be an array.');
  function resolveScope(scope) {
    if (scope === undefined) return undefined;
    if (typeof scope !== 'string' || !path.isAbsolute(scope)) throw new Error('Tool scope must be an absolute directory.');
    const directory = fs.realpathSync(scope);
    if (!fs.statSync(directory).isDirectory() || /[,"\r\n]/.test(directory)) {
      throw new Error('Tool scope must be a directory supported by Docker bind mounts.');
    }
    for (const privateDirectory of [memoryDirectory, authDirectory]) {
      if (contains(directory, privateDirectory) || contains(privateDirectory, directory)) {
        throw new Error('Tool scope cannot overlap owner Memory or Auth.');
      }
    }
    if (credentialFiles.some(file => contains(directory, file))) {
      throw new Error('Tool scope cannot include private credential files.');
    }
    return directory;
  }

  const sourceAdapters = await Promise.all(sourceConfig.map(async source => {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(source?.id ?? '') || source.id === 'internal' || !runtime.tool_sources.includes(source.id)) {
      throw new Error('A tool source needs a valid ID listed in tool_sources.');
    }
    if (source.adapter_module !== undefined) {
      if (source.trust !== 'trusted' || source.image || source.scope_directory !== undefined ||
          typeof source.source_kind !== 'string' || !source.source_kind.trim()) {
        throw new Error('An owner-configured tool adapter requires explicit trust and a source kind.');
      }
      if (source.url !== undefined) requireProtectedEndpoint(source.url);
      const factory = loadLocalFactory(source.adapter_module, 'createToolSource', 'Tool adapter');
      const adapter = await factory({ configuration: source, resolve_credential: vault?.resolve });
      if (typeof adapter?.discover !== 'function' || typeof adapter?.call !== 'function') {
        throw new Error('A tool adapter must provide discovery and invocation.');
      }
      return { id: source.id, kind: source.source_kind.trim(), trust: 'owner-installed', isolation: 'trusted-external', adapter };
    }
    if (source.image) {
      if (source.url || source.credential_id || source.headers ||
          ![undefined, 'untrusted', 'owner-installed'].includes(source.trust)) {
        throw new Error('An isolated MCP image receives only tool inputs and its configured workspace.');
      }
      return { id: source.id, kind: 'mcp', trust: source.trust ?? 'untrusted', isolation: 'container',
        adapter: createIsolatedMcpSource({ ...source, scope_directory: resolveScope(source.scope_directory) }) };
    }
    if (source.trust !== 'trusted' || source.scope_directory !== undefined) {
      throw new Error('For an external MCP endpoint, set trust to trusted explicitly. For isolation, configure an image.');
    }
    requireProtectedEndpoint(source.url);
    const headers = { ...source.headers };
    if (Object.keys(headers).some(name => /authorization|api.?key|cookie/i.test(name))) {
      throw new Error('Configure protected MCP credentials with credential_id.');
    }
    if (source.credential_id) {
      if (!vault) throw new Error('A protected MCP credential requires a vault and its own credential ID.');
      headers.authorization = 'Bearer ' + vault.resolve(source.credential_id,
        { service: source.id, destination: source.url, purpose: 'tool.mcp' });
    }
    return { id: source.id, kind: 'mcp', trust: 'owner-installed', isolation: 'trusted-external',
      adapter: createMcpToolSource({ ...source, headers }) };
  }));
  if (new Set(sourceAdapters.map(source => source.id)).size !== sourceAdapters.length) throw new Error('Duplicate MCP source ID.');
  const discoveryName = 'tool_discover';
  const preferenceToolName = (source, name) => source === 'internal' ? name : `${source}__${name}`;
  function selectedToolNames(preferences, visibility) {
    if (Array.isArray(preferences?.always_send_tools)) return preferences.always_send_tools;
    if (!Array.isArray(visibility)) return undefined;
    return visibility.filter(tool => tool && tool.visibility !== 'discoverable' &&
      typeof tool.source_id === 'string' && typeof tool.name === 'string')
      .map(tool => preferenceToolName(tool.source_id, tool.name));
  }
  async function loadTools(signal, authContext) {
    const authorize = call => authProvider.authorizeContext(authContext,
      { resource: `tool:${call.source_id}:${preferenceToolName(call.source_id, call.name)}`, action: 'execute' });
    const sourceHandlers = new Map();
    const memoryQueries = [
      ['memory_read', 'Read an owner Memory record by path', 'path', input => memory.read(input.path)],
      ['memory_list', 'List owner Memory records by path prefix', 'prefix', input => memory.list({ prefix: input.prefix })],
      ['memory_search', 'Search owner Memory for text', 'query', input => memory.search({ query: input.query })],
      ['memory_history', 'Read saved revision history for a Memory path', 'path', input => memory.history({ key: input.path })]
    ];
    const tools = [
      { name: 'auth_whoami', description: 'Read the authenticated actor identity', parameters: { type: 'object' } },
      { name: 'auth_check', description: 'Check the current actor for a resource and action',
        parameters: { type: 'object', required: ['resource', 'action'], properties: {
          resource: { type: 'string' }, action: { type: 'string' }
        } } },
      { name: 'auth_export', description: 'Export owner Auth rules and portable audit records', parameters: { type: 'object' } }
    ].map(tool => ({ ...tool, source: 'internal', required_permissions: ['auth:read'] }));
    const handlers = {
      auth_whoami: (_input, context) => authTools.auth_whoami({ actor_id: context.metadata.actor_id }),
      auth_check: (input, context) => authTools.auth_check({
        resource: input.resource, action: input.action, actor_id: context.metadata.actor_id
      }),
      auth_export: async () => {
        const { issuer_fingerprint, grants: signedGrants } = await grants.export();
        return { ...await authTools.auth_export(), portable_grants: { issuer_fingerprint, grants: signedGrants } };
      }
    };
    for (const [name, description, field, query] of memoryQueries) {
      tools.push({ name, description, source: 'internal', required_permissions: ['memory:read'],
        parameters: { type: 'object', required: [field], properties: { [field]: { type: 'string' } } } });
      handlers[name] = input => {
        if (typeof input[field] !== 'string' || (field !== 'prefix' && !input[field].trim())) {
          throw new Error('A Memory query requires a valid string argument.');
        }
        return query(input);
      };
    }
    tools.push({
      name: discoveryName, source: 'internal',
      description: 'Search available tools by query, or load the full definition of a tool by name.',
      parameters: { type: 'object', properties: { query: { type: 'string' }, name: { type: 'string' } },
        oneOf: [{ required: ['query'] }, { required: ['name'] }], additionalProperties: false }
    });
    const preferences = (await memory.read('preferences'))?.value;
    tools.push({
      name: 'skill_load', source: 'internal', required_permissions: ['memory:read'],
      description: 'Load instructions from an owner-enabled skill in Memory.',
      parameters: { type: 'object', properties: { key: { type: 'string' } },
        required: ['key'], additionalProperties: false }
    });
    handlers.skill_load = async (input, context) => {
      const key = input?.key;
      if (!validSkillKey(key) || !Array.isArray(preferences?.enabled_skills) ||
          !preferences.enabled_skills.includes(key) || !context.load_owner_skill) {
        throw new Error('This skill is unavailable or has not been enabled by the owner.');
      }
      const saved = (await memory.read(key))?.value;
      const instructions = typeof saved === 'string' ? saved : saved?.instructions;
      if (typeof instructions !== 'string' || !instructions.trim()) throw new Error('The specified skill is unavailable.');
      context.signal?.throwIfAborted();
      context.load_owner_skill(key, instructions);
      return { loaded: key };
    };
    const visibility = (await memory.read('tool-visibility'))?.value;
    const selected = selectedToolNames(preferences, visibility) ?? [];
    const builtinDefaults = Array.isArray(preferences?.always_send_tools) ? [] : tools.map(tool => tool.name);
    const alwaysSend = new Set([...builtinDefaults, ...selected]);
    alwaysSend.add(discoveryName);
    const selectedTools = new Set(alwaysSend);
    handlers[discoveryName] = async input => {
      if (typeof input.name === 'string' && input.name && input.query === undefined) {
        const tool = tools.find(candidate => preferenceToolName(candidate.source, candidate.name) === input.name);
        if (!tool) return { error: 'tool_not_allowed' };
        selectedTools.add(preferenceToolName(tool.source, tool.name));
        return tool;
      }
      if (typeof input.query !== 'string' || input.name !== undefined) throw new Error('Use one tool name or discovery query.');
      const query = input.query.trim().toLowerCase();
      return tools.filter(tool =>
        `${preferenceToolName(tool.source, tool.name)} ${tool.description}`.toLowerCase().includes(query))
        .slice(0, 10).map(({ name, source, description, authorization }) =>
          ({ name: preferenceToolName(source, name), source, description, authorization }));
    };
    const catalog = [{
      id: 'internal', trust: 'shipped', isolation: 'in-process', available: true,
      tools: tools.map(tool => tool.name)
    }];
    for (const { id, kind, trust, isolation, adapter } of sourceAdapters) {
      const entry = { id, trust, isolation, available: false, tools: [] };
      catalog.push(entry);
      let definitions;
      try {
        definitions = await withToolTimeout(signal, boundedSignal => adapter.discover(boundedSignal));
        const names = new Set();
        for (const definition of definitions) {
          const name = definition?.name;
          if (typeof name !== 'string' || !/^[A-Za-z0-9_-]+$/.test(name) || name.length + id.length + 2 > 64 || names.has(name)) {
            throw new Error('Invalid or duplicate tool name.');
          }
          names.add(name);
        }
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof AuditUnavailableError) throw error;
        emitAuditLog({ category: 'agent-loop', action: 'tool_discovery', outcome: 'failure', target: id });
        continue;
      }
      entry.available = true;
      const sourceCalls = new Map();
      sourceHandlers.set(id, sourceCalls);
      for (const definition of definitions) {
        const alias = `${id}__${definition.name}`;
        entry.tools.push(alias);
        tools.push({ name: definition.name, description: definition.description ?? '', parameters: definition.parameters ?? {},
          source: id, source_kind: kind, mutates_state: definition.mutates_state === true });
        sourceCalls.set(definition.name, async (input, context) => {
          const result = await withToolTimeout(context.signal,
            boundedSignal => adapter.call(definition.name, input, boundedSignal));
          if (result?.isError === true) throw new Error('The tool reported that the operation failed.');
          return result;
        });
      }
    }
    await Promise.all(tools.map(async tool => {
      tool.category = alwaysSend.has(preferenceToolName(tool.source, tool.name)) ? 'always-send' : 'discoverable';
      tool.authorization = await authorize({ source_id: tool.source, name: tool.name }) ? 'permitted' : 'not_permitted';
    }));
    return { tools, catalog, select_model_tools: tool => selectedTools.has(preferenceToolName(tool.source, tool.name)),
      tool_executor: createToolExecutor({
        tools, handlers, source_handlers: sourceHandlers, allowed_tool_sources: [...runtime.tool_sources, 'internal'],
        approval_gate: createApprovalGate({ decide: authProvider.decideApproval }),
        async request_approval(call, context, mutatesState) {
          const target = preferenceToolName(call.source_id, call.name);
          const policy = await authProvider.approvalPolicy({ action: 'tool.execute.write', target }, !mutatesState);
          if (policy !== 'prompt') return mutatesState || policy === undefined ? undefined : policy === 'allow';
          if (!context.emit_approval) return false;
          return toolApprovals.request({ tool_call_id: call.id, tool_name: target, context: authContext,
            signal: context.signal, emit: context.emit_approval });
        },
        authorize
      })
    };
  }
  const contextLimits = external ? Object.fromEntries(Object.entries(profiles).map(([name, profile]) => [name, profile.model_context_limits])) : undefined;
  const routes = await loadRuntimeFactory('PAA_GATEWAY_MODULE', 'createGatewayRoutes', createGatewayRoutes)({
    conversation_store: store,
    require_auth_context: true,
    agent_loop_handler: await loadRuntimeFactory('PAA_AGENT_LOOP_MODULE', 'createAgentLoopChatHandler', createAgentLoopChatHandler)({
      model_adapter: modelAdapter, bootstrap_prompt: bootstrapPrompt, bootstrap_actor_id: OWNER_ACTOR_ID,
      tools: [], load_tools: loadTools,
      verify_auth_context: context => authProvider.verifyContext(context),
      authorize_turn: context => authProvider.authorizeContext(context, { resource: 'conversation', action: 'write' })
        .catch(error => {
          if (error?.error_code === 'auth_unavailable') return false;
          throw error;
        }),
      ...(contextLimits ? { context_limits: contextLimits } : {})
    }),
    current_selection: currentSelection,
    ...(contextLimits ? { context_limits: contextLimits } : {})
  });
  const authenticate = createAuthMiddleware({ provider: authProvider, default_protected: true });
  const accept = (request, response) => {
    const audit = { actor_id: 'system', correlation_id: randomUUID(), write: auditStore.write };
    return withAuditContext(audit, () => handleRequest(request, response, audit));
  };
  const server = certificate
    ? https.createServer({ cert: fs.readFileSync(certificate), key: fs.readFileSync(privateKey), minVersion: 'TLSv1.2' }, accept)
    : http.createServer(accept);

  async function handleRequest(request, response, audit) {
    if (request.method === 'GET' && request.url === '/health') {
      sendJson(response, 200, { status: 'ok', architecture: 'PAA' });
      return;
    }
    try {
      const sharedOperation = request.method === 'POST' && (
        request.url === '/shared/memory/challenge' || request.url === '/shared/memory/read'
      );
      const headers = Object.fromEntries(Object.entries(request.headers).filter(([name]) =>
        !['x-actor-id', 'x-actor-permissions'].includes(name.toLowerCase())));
      const authorized = sharedOperation ? undefined
        : await authenticate({ method: request.method, path: request.url, headers, correlation_id: audit.correlation_id });
      if (authorized) audit.actor_id = authorized.actor.actor_id;
      let body;
      if (request.method === 'POST' || request.method === 'PUT') {
        const contentLength = Number(request.headers['content-length']);
        if (!Number.isSafeInteger(contentLength) || contentLength < 0) {
          sendJson(response, 411, { code: 'length_required', message: 'Content-Length required.' });
          return;
        }
        if (contentLength > MAX_REQUEST_BYTES) {
          let drained = 0;
          for await (const chunk of request) {
            drained += chunk.length;
            if (drained > MAX_DRAIN_BYTES) break;
          }
          sendJson(response, 413, { code: 'request_too_large', message: 'Request body too large.' });
          return;
        }
        const chunks = [];
        let length = 0;
        for await (const chunk of request) {
          length += chunk.length;
          if (length > MAX_REQUEST_BYTES) {
            sendJson(response, 413, { code: 'request_too_large', message: 'Request body too large.' });
            return;
          }
          chunks.push(chunk);
        }
        try { body = parseMemoryJson(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); }
        catch { sendJson(response, 400, { code: 'invalid_request', message: 'Malformed JSON.' }); return; }
      }
      if (sharedOperation) {
        response.setHeader('Cache-Control', 'no-store');
        try {
          await authProvider.assertAvailable();
          const result = request.url === '/shared/memory/challenge'
            ? await grants.challenge(body?.grant_id, body?.path)
            : await grants.read(body?.challenge_id, body?.signature, body?.path);
          sendJson(response, 200, result);
        } catch (error) {
          if (error instanceof GrantError) {
            emitAuditLog({ category: 'auth', action: 'shared_request_denied', outcome: 'deny' });
          }
          throw error;
        }
        return;
      }
      const approvalDecision = request.url?.match(/^\/approvals\/([0-9a-z-]+)\/decision$/i);
      if (request.method === 'POST' && approvalDecision) {
        const result = await toolApprovals.decide(approvalDecision[1], body, authorized.request.auth_context);
        response.setHeader('Cache-Control', 'no-store');
        sendJson(response, 200, result);
        return;
      }
      const grantPrefix = '/owner/auth/grants/';
      if (request.method === 'POST' && request.url.startsWith(grantPrefix)) {
        if (authorized.actor.actor_id !== OWNER_ACTOR_ID) {
          sendJson(response, 403, { code: 'forbidden', message: 'Owner authorization required.' });
          return;
        }
        if (body?.confirm !== true) {
          sendJson(response, 400, { code: 'invalid_request', message: 'Explicit owner confirmation is required.' });
          return;
        }
        response.setHeader('Cache-Control', 'no-store');
        const operation = request.url.slice(grantPrefix.length);
        if (operation === 'issue') {
          sendJson(response, 201, { envelope: await grants.issue(body.identity, body.path) });
          return;
        }
        if (operation === 'prepare') {
          sendJson(response, 200, await grants.prepare(body.envelope, body.issuer_fingerprint));
          return;
        }
        if (operation === 'prepare-reviewed') {
          sendJson(response, 200, await grants.prepareReviewed(body.identity, body.policy, body.public_key,
            body.source_revision, body.confirm_identity_and_scope, portableAuth.verifyExactRead));
          return;
        }
        if (operation === 'activate') {
          sendJson(response, 200, await grants.activate(body.challenge_id, body.signature));
          return;
        }
        if (operation === 'remove-identity') {
          sendJson(response, 200, { removed: await grants.remove(body.grant_id) });
          return;
        }
        sendJson(response, 404, { code: 'not_found', message: 'Grant operation not found.' });
        return;
      }
      if (['/owner/memory/export', '/owner/memory/restore', '/owner/memory/purge', '/owner/auth/export',
        '/owner/auth/revoke', '/owner/auth/tool-approvals', '/owner/model-disclosure', '/owner/tools',
        '/owner/preferences', '/owner/memory/import-gaps', '/owner/memory/compatibility',
        '/owner/memory/export?format=portable', '/owner/auth/portable', '/owner/auth/portable/import'].includes(request.url)) {
        if (authorized.actor?.actor_id !== OWNER_ACTOR_ID) {
          sendJson(response, 403, { code: 'forbidden', message: 'Owner authorization required.' });
          return;
        }
      }
      if (request.url === '/owner/auth/export' && request.method === 'GET') {
        const payload = await exportOwnerAuth();
        response.setHeader('Cache-Control', 'no-store');
        sendJson(response, 200, payload);
        return;
      }
      if (request.url === '/owner/auth/portable' && request.method === 'GET') {
        response.setHeader('Cache-Control', 'no-store');
        sendJson(response, 200, await exportPortableAuth());
        return;
      }
      if (request.url === '/owner/auth/portable/import' && request.method === 'POST') {
        if (body?.confirm !== true) {
          sendJson(response, 400, { code: 'invalid_request', message: 'Explicit owner confirmation is required.' });
          return;
        }
        response.setHeader('Cache-Control', 'no-store');
        sendJson(response, 200, await portableAuth.stage(body.archive));
        return;
      }
      if (request.url === '/owner/auth/revoke' && request.method === 'POST') {
        if (!body || typeof body.actor_id !== 'string' || !body.actor_id.trim() || body.confirm !== true) {
          sendJson(response, 400, { code: 'invalid_request', message: 'Actor ID and explicit revocation confirmation are required.' });
          return;
        }
        const revoked = await authProvider.revoke(body.actor_id, authorized.actor);
        sendJson(response, 200, { revoked });
        return;
      }
      if (request.url === '/owner/auth/tool-approvals' && request.method === 'PUT') {
        if (typeof body?.tool !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(body.tool) ||
            !['allow', 'deny', 'prompt'].includes(body.decision)) {
          sendJson(response, 400, { code: 'invalid_request', message: 'A valid tool and approval decision are required.' });
          return;
        }
        await authProvider.setToolApproval(body.tool, body.decision, authorized.actor);
        sendJson(response, 200, { tool: body.tool, decision: body.decision });
        return;
      }
      if (['/owner/memory/export', '/owner/memory/export?format=portable'].includes(request.url) && request.method === 'GET') {
        const portable = request.url.endsWith('?format=portable');
        const snapshot = await memory.export();
        const fields = ['format', 'exported_at', 'conversation_records', 'record_versions', 'preferences',
          'tool_visibility', 'purge_ledger', 'conversation_purge_ledger', 'purged_path_fingerprints', 'unapplied_import'];
        const records = portable ? Object.fromEntries(fields.map(key => [key, snapshot[key]])) : snapshot;
        if (portable && Array.isArray(snapshot.preferences?.always_send_tools)) {
          records.tool_visibility = snapshot.preferences.always_send_tools.map(name => {
            const alias = /^([a-z0-9][a-z0-9-]*)__([A-Za-z0-9_-]+)$/.exec(name);
            return alias ? { source_id: alias[1], name: alias[2] } : { source_id: 'internal', name };
          });
        }
        const payload = { ...records, auth: await (portable ? exportPortableAuth() : exportOwnerAuth()),
          protected_credentials: await exportProtectedVault(authRoot) };
        response.setHeader('Cache-Control', 'no-store');
        sendJson(response, 200, payload);
        return;
      }
      if (['/owner/memory/import-gaps', '/owner/memory/compatibility'].includes(request.url) && request.method === 'GET') {
        const snapshot = await memory.export();
        const saved = snapshot.entries.find(record => record.key === 'preferences')?.value;
        const gaps = Array.isArray(snapshot.unapplied_import?.gaps) ? [...snapshot.unapplied_import.gaps] : [];
        if (saved?.model && saved?.active_provider_profile) {
          const selection = describeSelection(saved.model, saved.active_provider_profile);
          if (!selection.disclosure) gaps.push({ path: 'preferences.model',
            reason: 'The saved model and provider pair is unavailable on this installation.' });
        }
        const savedTools = selectedToolNames(saved, snapshot.tool_visibility);
        if (savedTools?.length) {
          const context = authorized.request.auth_context;
          const { tools } = await loadTools(authProvider.contextSignal(context), context);
          const activeNames = new Set(tools.map(tool => preferenceToolName(tool.source, tool.name)));
          for (const name of savedTools) {
            if (!activeNames.has(name)) gaps.push({ path: 'preferences.always_send_tools',
              reason: 'A saved tool is unavailable on this installation.', tool: name });
          }
        }
        if (Array.isArray(saved?.enabled_skills)) {
          const keys = new Set(snapshot.entries.map(record => record.key));
          for (const key of saved.enabled_skills) {
            if (!keys.has(key)) gaps.push({ path: 'preferences.enabled_skills',
              reason: 'An enabled skill is unavailable on this installation.', skill: key });
          }
        }
        if (!customModelAdapter) {
          for (const conversation of snapshot.conversation_records ?? []) {
            const unsupported = new Set();
            for (const message of conversation.messages ?? []) {
              for (const part of message.content ?? []) {
                if (part.type === 'image' && (!openAICompatible || !/^(https?:\/\/|data:image\/)/i.test(part.url))) {
                  unsupported.add('image_input');
                }
                if (part.type === 'file' && (!openAICompatible || !/^data:[^;,]+;base64,/i.test(part.url))) {
                  unsupported.add('file_input');
                }
              }
            }
            for (const capability of unsupported) {
              gaps.push({ path: 'conversations/' + conversation.id, capability,
                reason: 'Saved content is preserved but the configured adapter cannot replay it.' });
            }
          }
        }
        response.setHeader('Cache-Control', 'no-store');
        sendJson(response, 200, { gaps });
        return;
      }
      if (request.url === '/owner/memory/restore' && request.method === 'POST') {
        if (!body || typeof body.path !== 'string' || !body.path.trim()
            || typeof body.version !== 'string' || !body.version.trim()) {
          sendJson(response, 400, { code: 'invalid_request', message: 'Memory path and version are required.' });
          return;
        }
        try {
          await memory.restore(body.path, body.version);
        } catch (error) {
          if (!(error instanceof MemoryVersionNotFoundError)) throw error;
          sendJson(response, 404, { code: 'version_not_found', message: error.message });
          return;
        }
        response.setHeader('Cache-Control', 'no-store');
        sendJson(response, 200, { path: body.path, restored_from: body.version });
        return;
      }
      if (request.url === '/owner/memory/purge' && request.method === 'POST') {
        if (!body || typeof body.path !== 'string' || !body.path.trim() || body.confirm !== true) {
          sendJson(response, 400, { code: 'invalid_request', message: 'Memory path and explicit purge confirmation are required.' });
          return;
        }
        const purged = await memory.purge(body.path);
        sendJson(response, 200, { purged });
        return;
      }
      if (request.method === 'GET' && request.url === '/owner/model-disclosure') {
        response.setHeader('Cache-Control', 'no-store');
        const selection = await currentSelection();
        if (!selection.disclosure) {
          sendJson(response, 503, { code: 'selection_unavailable', message: 'The selected model or provider is unavailable.' });
          return;
        }
        sendJson(response, 200, selection);
        return;
      }
      if (request.method === 'GET' && request.url === '/owner/tools') {
        const { catalog, tools } = await loadTools(authProvider.contextSignal(authorized.request.auth_context), authorized.request.auth_context);
        response.setHeader('Cache-Control', 'no-store');
        sendJson(response, 200, { sources: catalog, always_send_tools: tools.filter(tool => tool.category === 'always-send').map(tool => preferenceToolName(tool.source, tool.name)) });
        return;
      }
      if (request.url === '/owner/preferences') {
        if (request.method === 'GET') {
          const record = await memory.read('preferences');
          sendJson(response, record ? 200 : 503, record?.value ?? { code: 'selection_unavailable', message: 'Preferences unavailable.' });
          return;
        }
        if (request.method === 'PUT') {
          if (!body || typeof body.model !== 'string' || !body.model ||
              typeof body.active_provider_profile !== 'string' || !body.active_provider_profile) {
            sendJson(response, 400, { code: 'invalid_request', message: 'Model and active_provider_profile are required.' });
            return;
          }
          const requestedTools = body.always_send_tools;
          const requestedSkills = body.enabled_skills;
          if (requestedTools !== undefined && (!Array.isArray(requestedTools) ||
              !requestedTools.every(name => typeof name === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(name)))) {
            sendJson(response, 400, { code: 'invalid_request', message: 'always_send_tools must contain valid tool names.' });
            return;
          }
          if (requestedSkills !== undefined && (!Array.isArray(requestedSkills) ||
              !requestedSkills.every(validSkillKey))) {
            sendJson(response, 400, { code: 'invalid_request', message: 'enabled_skills must contain valid skills/ keys.' });
            return;
          }
          const selection = describeSelection(body.model, body.active_provider_profile);
          const changes = {
            model: body.model, active_provider_profile: body.active_provider_profile,
            ...(requestedTools === undefined ? {} : { always_send_tools: [...new Set(requestedTools)] }),
            ...(requestedSkills === undefined ? {} : { enabled_skills: [...new Set(requestedSkills)] })
          };
          const saved = await memory.read('preferences') ? await memory.edit('preferences', changes)
            : await memory.write('preferences', changes);
          sendJson(response, 200, { ...saved.value, disclosure: selection.disclosure });
          return;
        }
      }
      const client = new AbortController();
      response.once('close', () => { if (!response.writableFinished) client.abort(); });
      const authSignal = authProvider.contextSignal(authorized.request.auth_context);
      const routed = await routes.handle({ method: request.method, path: request.url,
        headers: authorized.request.headers, auth_context: authorized.request.auth_context,
        signal: authSignal ? combineAbortSignals([authSignal, client.signal]) : client.signal, auth_signal: authSignal, body });
      response.writeHead(routed.status, routed.headers);
      if (!routed.stream) { response.end(stringifyMemoryJson(routed.body ?? {})); return; }
      response.flushHeaders();
      for await (const event of routed.stream) {
        response.write(`event: ${event.event}\ndata: ${stringifyMemoryJson(event.data ?? {})}\n\n`);
      }
      response.end();
    } catch (error) {
      if (error instanceof GrantError) {
        sendJson(response, error.status_code, { code: error.error_code, message: error.message });
        return;
      }
      if (error instanceof AuditUnavailableError) {
        const payload = { code: 'audit_unavailable', message: 'The audit record could not be saved.' };
        if (response.headersSent) {
          response.end(`event: error\ndata: ${JSON.stringify({ ...payload, _event_type: 'error' })}\n\n`);
        } else {
          sendJson(response, 503, payload);
        }
        return;
      }
      if (response.headersSent) { response.end(); return; }
      if (error && typeof error.status_code === 'number') {
        sendJson(response, error.status_code, { code: error.error_code, message: error.message });
      } else {
        console.error(error);
        sendJson(response, 500, { code: 'internal_error', message: 'Gateway request failed.' });
      }
    }
  }
  console.log(initialSelection.disclosure?.message ?? 'The selected model or provider is unavailable.');
  server.listen(port, host, () => {
    const displayHost = host.includes(':') ? `[${host}]` : host;
    console.log(`PAA TypeScript starter listening at ${certificate ? 'https' : 'http'}://${displayHost}:${server.address().port}`);
  });
}

main().catch(error => { console.error(error); process.exitCode = 1; });
