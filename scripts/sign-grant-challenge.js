#!/usr/bin/env node
const fs = require('node:fs/promises');
const { createPrivateKey, sign } = require('node:crypto');

async function main() {
  const [filename, keyfile, ...extra] = process.argv.slice(2);
  if (!filename || !keyfile || extra.length) throw new Error('Usage: sign-grant-challenge.js <challenge.json> <agent-private-key.pem>');
  const challenge = JSON.parse(await fs.readFile(filename, 'utf8'));
  const message = JSON.parse(challenge.message);
  if (message.format !== 'paa-read-grant-challenge/1' || !['activate', 'read'].includes(message.purpose) ||
      message.id !== challenge.challenge_id || !Number.isFinite(message.expires) || message.expires <= Date.now()) {
    throw new Error('Invalid or expired grant challenge.');
  }
  const key = createPrivateKey(await fs.readFile(keyfile));
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('This challenge requires an Ed25519 key.');
  const signature = sign(null, Buffer.from(challenge.message), key).toString('base64url');
  console.log(JSON.stringify({ challenge_id: challenge.challenge_id, signature, path: message.path }, null, 2));
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
