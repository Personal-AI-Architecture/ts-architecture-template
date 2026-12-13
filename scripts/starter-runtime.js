const { existsSync } = require('node:fs');
const { homedir } = require('node:os');
const { join } = require('node:path');
const { loadRuntimeConfiguration } = require('../src/config/loader.ts');

function loadStarterRuntime() {
  const legacy = loadRuntimeConfiguration();
  if (existsSync(legacy.memory_root)) return legacy;
  return loadRuntimeConfiguration({ cwd: join(homedir(), '.paa-typescript-template') });
}

module.exports = { loadStarterRuntime };
