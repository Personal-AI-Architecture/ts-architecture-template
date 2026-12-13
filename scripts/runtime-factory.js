const { resolve } = require('node:path');

// A deployment can replace one component by supplying a local module with its public factory.
function loadRuntimeFactory(variable, exportedName, builtIn) {
  const setting = process.env[variable];
  if (setting === undefined) return builtIn;
  return loadLocalFactory(setting, exportedName, variable);
}

function loadLocalFactory(setting, exportedName, label) {
  if (typeof setting !== 'string' || !setting.trim()) throw new Error(`${label} requires a local module path.`);
  const factory = require(resolve(setting))[exportedName];
  if (typeof factory !== 'function') throw new Error(`${label} must export ${exportedName}.`);
  return factory;
}

module.exports = { loadLocalFactory, loadRuntimeFactory };
