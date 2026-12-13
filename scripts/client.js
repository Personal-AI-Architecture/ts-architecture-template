#!/usr/bin/env node
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const tls = require('node:tls');
const { createInterface } = require('node:readline/promises');
const { pipeline } = require('node:stream/promises');
const { StringDecoder } = require('node:string_decoder');
const { ownerToken } = require('./owner-token.js');

const usage = 'Usage: node scripts/client.js model | tools | list | show ID | export [--portable] | transfer-status | send TEXT [--confirm-selection ID] | resume ID TEXT [--confirm-selection ID] | decide REQUEST_ID approved|denied|cancelled';
const maxResponseBytes = 16 * 1024 * 1024;

function safeCode(value) {
  return typeof value === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(value) ? value : 'request_failed';
}

function newGatewayClient() {
  const base = new URL(process.env.PAA_GATEWAY_URL || 'http://127.0.0.1:8000');
  const loopback = base.hostname === 'localhost' || base.hostname === '[::1]' ||
    /^127\.\d+\.\d+\.\d+$/.test(base.hostname);
  if (base.username || base.password || base.pathname !== '/' || base.search || base.hash ||
      (base.protocol !== 'https:' && !(base.protocol === 'http:' && loopback))) {
    throw new Error('Use an HTTPS Gateway origin or a loopback HTTP Gateway origin.');
  }
  const certFile = process.env.PAA_GATEWAY_CA_FILE;
  if (certFile && base.protocol !== 'https:') throw new Error('A Gateway CA file requires HTTPS.');
  const ca = certFile ? [...tls.rootCertificates, fs.readFileSync(certFile)] : undefined;
  const token = ownerToken();
  const transport = base.protocol === 'https:' ? https : http;
  function request(route, { body, headers } = {}) {
    const data = body === undefined ? undefined : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const outgoing = transport.request(new URL(route, base), {
        method: data === undefined ? 'GET' : 'POST',
        headers: {
          'X-API-Key': token,
          ...headers,
          ...(data === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) })
        },
        ...(base.protocol === 'https:' ? { minVersion: 'TLSv1.2', rejectUnauthorized: true, ca } : {})
      }, resolve);
      outgoing.once('error', () => reject(new Error('Unable to connect securely to the Gateway.')));
      outgoing.setTimeout(120_000, () => outgoing.destroy());
      outgoing.end(data);
    });
  }
  return { request, base };
}

async function readJson(response) {
  const chunks = [];
  let length = 0;
  for await (const chunk of response) {
    length += chunk.length;
    if (length > maxResponseBytes) throw new Error('Gateway reply is too large.');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks));
  } catch {
    throw new Error('Invalid Gateway JSON reply.');
  }
}

async function requireSuccess(response) {
  if (response.statusCode >= 200 && response.statusCode < 300) return;
  const error = await readJson(response).catch(() => null);
  throw new Error(`Gateway request failed (${response.statusCode}, ${safeCode(error?.code)}).`);
}

function disclose(selection, base) {
  const { disclosure } = selection;
  if (!disclosure || !/^[a-f0-9]{64}$/.test(selection.selection_id) ||
      typeof disclosure.message !== 'string' || !['local', 'remote'].includes(disclosure.location)) {
    throw new Error('The Gateway did not return a current model disclosure.');
  }
  process.stderr.write(`Model ${selection.model} via provider ${selection.provider}\nGateway ${base.origin}\n${disclosure.message}\nSelection ID ${selection.selection_id}\n`);
}

async function confirm(selection, supplied) {
  if (supplied !== undefined) return supplied === selection.selection_id;
  if (!process.stdin.isTTY) throw new Error('Use --confirm-selection with the current selection ID for noninteractive use.');
  const terminal = createInterface({ input: process.stdin, output: process.stderr, terminal: false });
  try {
    return /^y(?:es)?$/i.test((await terminal.question('Send this message? [y/N] ')).trim());
  } finally {
    terminal.close();
  }
}

async function streamTurn(response) {
  await requireSuccess(response);
  if (!response.headers['content-type']?.startsWith('text/event-stream')) {
    response.destroy();
    throw new Error('The Gateway did not return a conversation stream.');
  }
  const conversation = response.headers['x-conversation-id'];
  if (conversation) process.stderr.write(`Conversation ${conversation}\n`);
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  let bytes = 0;
  let completed = false;
  for await (const chunk of response) {
    bytes += chunk.length;
    if (bytes > maxResponseBytes) throw new Error('The conversation stream is too large.');
    buffer += decoder.write(chunk);
    for (let boundary; (boundary = /\r?\n\r?\n/.exec(buffer)) !== null;) {
      const lines = buffer.slice(0, boundary.index).split(/\r?\n/);
      buffer = buffer.slice(boundary.index + boundary[0].length);
      const event = lines.find(line => line.startsWith('event:'))?.slice(6).trim();
      const data = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
      if (!event || !data) continue;
      const payload = JSON.parse(data);
      if (event === 'text-delta') process.stdout.write(payload.delta ?? payload.text ?? payload.content ?? '');
      if (event === 'context_notice') process.stderr.write(`Context notice ${JSON.stringify(payload)}\n`);
      if (event === 'approval-request') process.stderr.write(`Approval required. Review the request and use decide REQUEST_ID approved|denied|cancelled from another terminal.\n${JSON.stringify(payload)}\n`);
      if (event === 'approval-result') process.stderr.write(`Approval result ${JSON.stringify(payload)}\n`);
      if (event === 'error') throw new Error(`Conversation failed (${safeCode(payload.code)}).`);
      if (event === 'done') completed = true;
    }
  }
  process.stdout.write('\n');
  if (!completed) throw new Error('The conversation stream ended before completion.');
}

async function main() {
  const [action, ...args] = process.argv.slice(2);
  if (action === '--help' || action === 'help') {
    console.log(usage);
    return;
  }
  const { request, base } = newGatewayClient();
  if (action === 'send' || action === 'resume') {
    let selectionId;
    if (args.length >= 2 && args.at(-2) === '--confirm-selection') selectionId = args.splice(-2)[1];
    const [conversation, text] = action === 'resume' ? args : [null, args[0]];
    if (!text?.trim() || args.length !== (action === 'resume' ? 2 : 1) || (conversation && !/^[A-Za-z0-9_-]+$/.test(conversation))) {
      throw new Error(usage);
    }
    const current = await request('/owner/model-disclosure');
    await requireSuccess(current);
    const selection = await readJson(current);
    disclose(selection, base);
    if (!(await confirm(selection, selectionId))) throw new Error('Message left unsent. Confirm the current selection to send it.');
    const route = conversation ? `/conversations/${conversation}/messages` : '/conversations/messages';
    await streamTurn(await request(route, {
      headers: { 'If-PAA-Model-Selection': selection.selection_id },
      body: { content: [{ type: 'text', text }] }
    }));
    return;
  }
  let route;
  let body;
  const simpleRoutes = new Map([
    ['model', '/owner/model-disclosure'], ['tools', '/owner/tools'], ['list', '/conversations'],
    ['transfer-status', '/owner/memory/compatibility']
  ]);
  if (simpleRoutes.has(action) && args.length === 0) route = simpleRoutes.get(action);
  if (action === 'show' && args.length === 1 && /^[A-Za-z0-9_-]+$/.test(args[0])) route = `/conversations/${args[0]}`;
  if (action === 'export' && (args.length === 0 || (args.length === 1 && args[0] === '--portable'))) {
    route = '/owner/memory/export' + (args.length ? '?format=portable' : '');
  }
  if (action === 'decide' && args.length === 2 && /^[A-Za-z0-9_-]+$/.test(args[0]) &&
      ['approved', 'denied', 'cancelled'].includes(args[1])) {
    route = `/approvals/${args[0]}/decision`;
    body = { decision: args[1] };
  }
  if (!route) throw new Error(usage);
  const response = await request(route, { body });
  await requireSuccess(response);
  if (action === 'export' || action === 'show') {
    await pipeline(response, process.stdout);
  } else {
    const result = await readJson(response);
    if (action === 'model') disclose(result, base);
    else console.log(JSON.stringify(result, null, 2));
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
