const { readFile, writeFile, rename, rm } = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const { join } = require('node:path');

// The replacement stores and updates one portable document instead of using
// the default separate files and history journal.
exports.createMemoryTools = async ({ memory_root, approvals }) => {
  const filename = join(memory_root, 'open-memory.json');
  let state = JSON.parse(await readFile(filename, 'utf8'));
  let queue = Promise.resolve();
  const all = () => [...state.entries, ...state.conversations];
  const read = async key => structuredClone(all().find(record => record.key === key) ?? null);
  async function persist(next, signal) {
    const temporary = filename + '.' + randomUUID();
    await writeFile(temporary, JSON.stringify(next) + '\n', { mode: 0o600, flag: 'wx' });
    try {
      signal?.throwIfAborted();
      await rename(temporary, filename);
      state = next;
    } finally {
      await rm(temporary, { force: true });
    }
  }
  function change(key, action, buildValue, expected, signal) {
    const result = queue.then(async () => {
      const previous = await read(key);
      if (expected !== undefined && (previous?.revision ?? previous?.updated_at ?? null) !== expected) {
        throw Object.assign(new Error('Memory conflict.'), { status_code: 409, error_code: 'memory_conflict' });
      }
      const inConversation = key.startsWith('conversations/');
      if (!inConversation && !await approvals.decide({ action: 'memory.' + action, target: key })) {
        throw new Error('Memory operation denied.');
      }
      const next = structuredClone(state);
      const field = inConversation ? 'conversations' : 'entries';
      next[field] = next[field].filter(record => record.key !== key);
      if (action === 'purge') {
        next.history = next.history.filter(record => record.key !== key);
        await persist(next, signal);
        return Boolean(previous);
      }
      if (action === 'delete' && !previous) return false;
      const now = new Date().toISOString();
      const value = action === 'delete' ? null : buildValue(previous);
      const record = { key, value, created_at: previous?.created_at ?? now, updated_at: now, revision: randomUUID() };
      if (action !== 'delete') next[field].push(record);
      next.history.push({ id: randomUUID(), timestamp: now, key, operation: action,
        previous_state: previous?.value ?? null, next_state: value });
      await persist(next, signal);
      return action === 'delete' ? true : record;
    });
    queue = result.catch(() => {});
    return result;
  }
  return {
    read,
    write: (key, value, expected) => change(key, 'write', () => value, expected),
    edit: (key, patch) => change(key, 'edit', previous => ({ ...previous?.value, ...patch })),
    delete: (key, expected) => change(key, 'delete', undefined, expected),
    purge: key => change(key, 'purge'),
    restore: (key, version) => change(key, 'restore', () => {
      const revision = state.history.find(record => record.id === version && record.key === key);
      if (!revision || revision.operation === 'delete') throw new Error('No recoverable version.');
      return revision.next_state;
    }),
    list: async ({ prefix = '' } = {}) => structuredClone(all().filter(record => record.key.startsWith(prefix))),
    search: async ({ query, limit = 50 }) => structuredClone(all().filter(record =>
      JSON.stringify(record).toLowerCase().includes(query.toLowerCase())).slice(0, limit)),
    history: async ({ key, limit = 1000 } = {}) => structuredClone(state.history.filter(record =>
      key === undefined || record.key === key).slice(-limit)),
    export: async () => structuredClone(state),
    saveConversation: (id, messages, metadata, expected, signal) =>
      change('conversations/' + id, 'write', () => ({ conversation_id: id, messages, metadata }), expected, signal),
    getConversation: id => read('conversations/' + id)
  };
};

// An independent, single-owner Auth adapter that consumes the exported records.
// The replacement owner signs in with a new deployment credential.
exports.createAuthProvider = async config => {
  const original = JSON.parse(await readFile(join(config.state_root, 'portable-auth.json'), 'utf8'));
  const owner = original.actors.find(actor => actor.actor_id === config.owner_actor_id);
  if (!owner || !owner.permissions.includes('*') || owner.disabled) {
    throw new Error('The portable owner fixture requires an active full-access owner.');
  }
  const token = config.seed_actors.find(actor => actor.actor_id === owner.actor_id).token;
  const verified = new WeakSet();
  const contexts = new WeakMap();
  const identity = () => ({
    actor_id: owner.actor_id, display_name: owner.display_name, permissions: owner.permissions,
    authenticated_at: new Date().toISOString()
  });
  async function authorize(actor, { resource, action }) {
    const matched = original.policies.filter(policy =>
      (policy.resource === '*' || policy.resource === resource) && (policy.action === '*' || policy.action === action));
    return { actor_id: actor?.actor_id ?? null, resource, action, allowed: actor?.actor_id === owner.actor_id,
      required_permissions: matched.flatMap(policy => policy.required_permissions) };
  }
  async function approvalPolicy({ action, target }, exact = false) {
    const rule = original.approval_rules.find(candidate => candidate.action === action &&
      (candidate.target === target || (!exact && candidate.target.endsWith('*') &&
        target.startsWith(candidate.target.slice(0, -1)))));
    return rule?.decision;
  }
  return {
    auth_mode: 'enforced',
    async assertAvailable() { await readFile(join(config.state_root, 'portable-auth.json'), 'utf8'); },
    async authenticate({ headers }) {
      if (headers?.['x-api-key'] !== token && headers?.authorization !== 'Bearer ' + token) return null;
      const actor = identity();
      verified.add(actor);
      return actor;
    },
    findActor: async actorId => actorId === owner.actor_id ? identity() : null,
    authorize,
    inspectAuthorization: (actorId, access) => authorize(actorId === owner.actor_id ? identity() : null, access),
    buildActorHeaders: actor => ({ 'X-Actor-ID': actor.actor_id, 'X-Actor-Permissions': '*' }),
    issueContext(actor, correlation_id) {
      if (!verified.has(actor)) throw new Error('Unverified actor.');
      const context = { actor: owner.identity, authentication_id: randomUUID(),
        authenticated_at: actor.authenticated_at, correlation_id };
      contexts.set(context, actor);
      return context;
    },
    verifyContext: context => contexts.has(context),
    async authorizeContext(context, access) {
      return contexts.has(context) && (await authorize(contexts.get(context), access)).allowed;
    },
    contextSignal: () => undefined,
    whoami: actor => actor,
    approvalPolicy,
    decideApproval: async input => await approvalPolicy(input) === 'allow',
    async exportState() {
      return { ...original, audit_records: [...original.audit_records, ...await config.export_audit_records()] };
    }
  };
};

exports.createModelAdapter = () => ({
  async *stream(request) {
    const last = request.messages.at(-1);
    if (last.role === 'tool') {
      const ownerSkill = request.messages.some(message => message.role === 'system' &&
        JSON.stringify(message.content).includes('Owner-enabled skill from Memory (skills/day-plan)') &&
        JSON.stringify(message.content).includes('Reply with portable skill marker.'));
      if (request.messages.some(message => message.role === 'system' &&
          JSON.stringify(message.content).includes('Ordinary note marker'))) {
        throw new Error('Ordinary data unexpectedly acquired instruction authority.');
      }
      yield { type: 'text-delta', delta: { content: ownerSkill ? 'portable skill marker' : 'Fixture completed.' } };
    } else {
      const text = Array.isArray(last.content) ? last.content.find(part => part.type === 'text')?.text : last.content;
      const available = {
        identity: ['auth_whoami', {}],
        permissions: ['auth_check', { resource: 'conversation', action: 'write' }],
        authdata: ['auth_export', {}],
        memory: ['memory_search', { query: 'seaside' }],
        semantic: ['similar', { query: 'ocean' }, 'search'],
        skill: ['skill_load', { key: 'skills/day-plan' }],
        unapproved: ['skill_load', { key: 'skills/disabled' }],
        note: ['memory_read', { path: 'documents/ordinary' }]
      };
      const selected = available[text];
      if (selected) {
        const [name, args, source_id] = selected;
        yield { type: 'tool-call', delta: { id: randomUUID(), name, arguments: JSON.stringify(args), ...(source_id ? { source_id } : {}) } };
      } else {
        yield { type: 'text-delta', delta: { content: 'Fixture replied.' } };
      }
    }
    yield { type: 'done' };
  }
});

// Orthogonal semantic-index fixture. Matching terms about water share a vector
// dimension even when the stored note and query share no literal words.
exports.createToolSource = async ({ configuration }) => ({
  async discover() {
    return [{ name: 'similar', description: 'Find semantically similar notes', parameters: {
      type: 'object', properties: { query: { type: 'string' } }
    } }];
  },
  async call(_name, { query }) {
    const vectors = JSON.parse(await readFile(configuration.index_file, 'utf8'));
    const queryVector = [/sea|shor|ocean|coast/i.test(query) ? 1 : 0, /bread|baking|oven/i.test(query) ? 1 : 0];
    return vectors.filter(item => item.vector.reduce((score, dimension, index) =>
      score + dimension * queryVector[index], 0) > 0).map(item => item.text);
  }
});
