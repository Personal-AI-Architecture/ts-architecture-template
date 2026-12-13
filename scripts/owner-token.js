const fs = require('node:fs');
const path = require('node:path');

function resolvedLocation(location) {
  const absolute = path.resolve(location);
  try {
    return fs.realpathSync(absolute);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const parent = path.dirname(absolute);
    if (parent === absolute) throw error;
    return path.join(resolvedLocation(parent), path.basename(absolute));
  }
}

function contains(parent, child) {
  const relative = path.relative(parent, child);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function privateFile(filename) {
  // Node's file mode on Windows cannot establish that other users lack access.
  if (process.platform === 'win32') throw new Error('Load private inputs into a process-local environment on Windows.');
  const descriptor = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const info = fs.fstatSync(descriptor);
    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077) !== 0 || info.size > 1024) {
      throw new Error('Use a private file owned by the current user.');
    }
    const bytes = Buffer.alloc(1025);
    const length = fs.readSync(descriptor, bytes, 0, bytes.length, 0);
    if (length > 1024) throw new Error('The private file exceeds 1024 bytes.');
    return bytes.subarray(0, length);
  } finally {
    fs.closeSync(descriptor);
  }
}

function ownerToken(env = process.env) {
  if (!env.PAA_OWNER_TOKEN_FILE) {
    if (!env.PAA_DEMO_API_KEY) throw new Error('Set PAA_OWNER_TOKEN_FILE or PAA_DEMO_API_KEY.');
    return env.PAA_DEMO_API_KEY;
  }
  if (env.PAA_DEMO_API_KEY) throw new Error('Choose one owner credential source.');
  const bytes = privateFile(env.PAA_OWNER_TOKEN_FILE);
  try {
    const token = bytes.toString('utf8').trim();
    if (!/^[\x21-\x7e]+$/.test(token)) throw new Error('Invalid owner-token file.');
    return token;
  } finally {
    bytes.fill(0);
  }
}

module.exports = { ownerToken, privateFile, resolvedLocation, contains };
