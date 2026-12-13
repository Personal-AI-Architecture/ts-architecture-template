#!/usr/bin/env node
const { createHash, randomUUID } = require('node:crypto');
const { readFile } = require('node:fs/promises');
require('./ts-require.js').installTypeScriptRequire();
const { isExactJsonNumber, parseMemoryJson, stringifyMemoryJson } = require('../src/types/json.ts');

const STATE_KEY = 'product-defaults';
const VERSION = 1;
const PRODUCT_DEFAULTS_LOCK = '.product-defaults.lock';

function validRecordKey(key) {
  return typeof key === 'string' && /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(key) &&
    key.length <= 200 && key !== STATE_KEY && !/^conversations(?:\/|$)/.test(key);
}

function recordRevision(record) {
  return record?.revision ?? record?.updated_at ?? null;
}

function sortedRecord(value) {
  if (Array.isArray(value)) return value.map(sortedRecord);
  if (!value || typeof value !== 'object' || isExactJsonNumber(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, sortedRecord(value[key])]));
}

function digest(value) {
  return createHash('sha256').update(stringifyMemoryJson(sortedRecord(value))).digest('hex');
}

function isRecord(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function validateManifest(manifest) {
  if (!isRecord(manifest) || manifest.schema_version !== VERSION ||
      typeof manifest.product_id !== 'string' || !/^[A-Za-z0-9._-]{1,80}$/.test(manifest.product_id) ||
      !isRecord(manifest.records) || !Object.keys(manifest.records).every(validRecordKey) ||
      Object.keys(manifest).some(key => !['schema_version', 'product_id', 'entry_point', 'records'].includes(key))) {
    throw new Error('Invalid product defaults manifest. Use schema version 1, a product ID and Memory records.');
  }
  if (manifest.entry_point !== undefined && (!validRecordKey(manifest.entry_point) ||
      typeof manifest.records[manifest.entry_point] !== 'string' || !manifest.records[manifest.entry_point].trim())) {
    throw new Error('A product entry point must name a non-empty text record in the manifest.');
  }
  if (Object.hasOwn(manifest.records, 'preferences')) {
    const prefs = manifest.records.preferences;
    if (!isRecord(prefs) || typeof prefs.model !== 'string' || !prefs.model.trim() ||
        typeof prefs.active_provider_profile !== 'string' || !prefs.active_provider_profile.trim()) {
      throw new Error('A product preferences record must provide a model and active provider profile.');
    }
  }
  return manifest;
}

async function applyProductDefaults(memory, manifest) {
  if (manifest) validateManifest(manifest);
  let savedState = await memory.read(STATE_KEY);
  let previous = savedState?.value;
  if (!manifest && !previous) return { installed: [], removed: [], retained: [], notices: [] };
  if (previous && (!isRecord(previous) || previous.schema_version !== VERSION || !isRecord(previous.records))) {
    throw new Error('Existing product defaults tracking data is invalid.');
  }
  if (manifest && previous && manifest.product_id !== previous.product_id) {
    throw new Error('Remove the current product defaults before installing another product.');
  }

  async function checkpoint(state) {
    savedState = await memory.write(STATE_KEY, state, recordRevision(savedState));
  }

  if (previous?.pending) {
    const { pending, ...state } = previous;
    if (!validRecordKey(pending.key) || (pending.revision !== null &&
        (typeof pending.revision !== 'string' || typeof pending.offered !== 'string'))) {
      throw new Error('Existing product defaults tracking data contains an invalid pending operation.');
    }
    const current = await memory.read(pending.key);
    const records = Object.assign(Object.create(null), state.records);
    if (pending.revision === null) {
      if (!current) delete records[pending.key];
    } else if (recordRevision(current) === pending.revision && digest(current.value) === pending.offered) {
      records[pending.key] = { revision: pending.revision, offered: pending.offered };
    } else if (!current && (await memory.history({ key: pending.key })).some(change => change.id === `chg_${pending.revision}`)) {
      // The product write committed, then the owner deleted it before retrying.
      records[pending.key] = { revision: null, offered: pending.offered };
    }
    previous = { ...state, records };
    await checkpoint(previous);
  }

  const nextEntries = manifest?.records ?? {};
  const priorEntries = previous?.records ?? {};
  const nextState = Object.assign(Object.create(null), priorEntries);
  const changes = { installed: [], removed: [], retained: [] };
  const notices = [];
  const checkpointState = previous ?? { schema_version: VERSION, product_id: manifest.product_id, notices: [] };

  async function trackPending(key, revision, offered) {
    await checkpoint({ ...checkpointState, records: { ...nextState }, pending: { key, revision, offered } });
  }

  async function trackCompleted() {
    await checkpoint({ ...checkpointState, records: { ...nextState } });
  }

  for (const key of new Set([...Object.keys(priorEntries), ...Object.keys(nextEntries)])) {
    if (!validRecordKey(key)) throw new Error('Existing product defaults tracking data contains an invalid key.');
    const previousEntry = Object.hasOwn(priorEntries, key) ? priorEntries[key] : undefined;
    const present = Object.hasOwn(nextEntries, key);
    const current = await memory.read(key);
    const revision = recordRevision(current);
    const offered = present ? digest(nextEntries[key]) : null;
    const currentDigest = current ? digest(current.value) : null;
    const productOwned = previousEntry
      ? !!current && revision === previousEntry.revision && currentDigest === previousEntry.offered
      : !current;

    if (!productOwned) {
      changes.retained.push(key);
      const previousNotice = previous?.notices?.find(notice => notice.key === key);
      if (currentDigest !== offered && (previousEntry?.offered !== offered || previousNotice)) {
        notices.push({ key, reason: present ? 'owner_override_kept' : 'owner_record_kept' });
      }
      if (present) nextState[key] = { revision: null, offered };
      else delete nextState[key];
      continue;
    }

    if (!present) {
      if (current) {
        await trackPending(key, null, null);
        if (await memory.delete(key, revision)) changes.removed.push(key);
        delete nextState[key];
        await trackCompleted();
      }
      continue;
    }

    if (currentDigest === offered) continue;
    const installationRevision = randomUUID();
    await trackPending(key, installationRevision, offered);
    await memory.write(key, nextEntries[key], revision, installationRevision);
    nextState[key] = { revision: installationRevision, offered };
    await trackCompleted();
    changes.installed.push(key);
  }

  if (manifest) {
    const state = {
      schema_version: VERSION, product_id: manifest.product_id,
      ...(manifest.entry_point ? { entry_point: manifest.entry_point } : {}),
      records: nextState, notices
    };
    if (!savedState || digest(savedState.value) !== digest(state)) await checkpoint(state);
  } else {
    await memory.delete(STATE_KEY, recordRevision(savedState));
  }

  return { ...changes, notices };
}

async function getBootstrapPrompt(memory, configuredEntryPoint) {
  const state = (await memory.read(STATE_KEY))?.value;
  if (state?.pending) throw new Error('A product defaults operation was interrupted. Apply its manifest again or remove the product defaults before starting Gateway.');
  const entryPoint = configuredEntryPoint ?? state?.entry_point;
  if (entryPoint === undefined) return undefined;
  if (!validRecordKey(entryPoint)) throw new Error('The configured Memory entry point is invalid.');
  return `Start by using memory_read on ${JSON.stringify(entryPoint)} for your instructions. ` +
    'If the tool is unavailable, use tool_discover to find it. If the entry point is missing or unreadable, tell the owner which record could not be read.';
}

async function main() {
  const [action, file, ...args] = process.argv.slice(2);
  const validCommand = action === 'apply' ? Boolean(file) : action === 'remove' && file === undefined;
  if (args.length || !validCommand) {
    throw new Error('Usage: node scripts/product-defaults.js apply <manifest.json> or node scripts/product-defaults.js remove');
  }
  const manifest = file ? validateManifest(parseMemoryJson(await readFile(file, 'utf8'))) : null;
  const { loadStarterRuntime } = require('./starter-runtime.js');
  const { createMemoryTools } = require('../src/memory/tools.ts');
  const { withMemoryLock } = require('../src/memory/lock.ts');
  const runtime = loadStarterRuntime();
  const memory = await createMemoryTools({ memory_root: runtime.memory_root, approvals: { mode: 'disabled' } });
  const result = await withMemoryLock(runtime.memory_root, () => applyProductDefaults(memory, manifest), PRODUCT_DEFAULTS_LOCK);
  console.log(JSON.stringify(result, null, 2));
}

if (require.main === module) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}

module.exports = { applyProductDefaults, getBootstrapPrompt, PRODUCT_DEFAULTS_LOCK };
