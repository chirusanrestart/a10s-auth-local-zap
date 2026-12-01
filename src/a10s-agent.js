import 'dotenv/config';
import { mkdir, open, readFile, readdir, rename, unlink, rm } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';

const WS_URL = process.env.WS_URL || 'wss://nina-bot.hostless.app/storage';
const A10S_TOKEN = process.env.A10S_TOKEN;
const AUTH_DIR = path.resolve(process.env.AUTH_DIR || './auth-data');
const RECONNECT_DELAY_MS = Number(process.env.RECONNECT_DELAY_MS || 3000);
const JOURNAL_PATH = path.join(AUTH_DIR, 'pending-batch.json');

if (!WS_URL || !A10S_TOKEN) {
  throw new Error('A10s agent requires WS_URL and A10S_TOKEN in .env');
}

let writeQueue = Promise.resolve();
let stopping = false;

function safeType(type) {
  if (typeof type !== 'string' || !/^[a-z0-9-]{1,80}$/i.test(type)) {
    throw new Error('Invalid key type');
  }
  return type;
}

function keyPath(type, id) {
  safeType(type);
  if (typeof id !== 'string' || id.length > 2048) {
    throw new Error('Invalid key id');
  }
  const encodedId = Buffer.from(id, 'utf8').toString('base64url');
  return path.join(AUTH_DIR, 'keys', type, `${encodedId}.json`);
}

async function atomicWrite(filePath, content) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  const handle = await open(tempPath, 'w', 0o600);
  try {
    await handle.writeFile(content, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(tempPath, filePath);
}

async function applyChanges(changes) {
  for (const change of changes) {
    if (change.kind === 'creds') {
      if (typeof change.json !== 'string') throw new Error('Invalid creds payload');
      await atomicWrite(path.join(AUTH_DIR, 'creds.json'), change.json);
      continue;
    }

    if (change.kind !== 'key') throw new Error('Unknown change kind');
    const filePath = keyPath(change.type, change.id);

    if (change.json === null) {
      await unlink(filePath).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
    } else {
      if (typeof change.json !== 'string') throw new Error('Invalid key payload');
      await atomicWrite(filePath, change.json);
    }
  }
}

function enqueueWrite(task) {
  const result = writeQueue.then(task);
  writeQueue = result.catch(() => {});
  return result;
}

async function recoverJournal() {
  await mkdir(AUTH_DIR, { recursive: true });
  let raw;
  try {
    raw = await readFile(JOURNAL_PATH, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }

  const journal = JSON.parse(raw);
  if (!Array.isArray(journal.changes)) throw new Error('Invalid pending journal');
  await applyChanges(journal.changes);
  await unlink(JOURNAL_PATH);
  console.log('[A10s] pending batch recovered');
}

async function createSnapshot() {
  await recoverJournal();
  let creds = null;
  try {
    creds = await readFile(path.join(AUTH_DIR, 'creds.json'), 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  const keys = [];
  const keysRoot = path.join(AUTH_DIR, 'keys');
  let types = [];
  try {
    types = await readdir(keysRoot, { withFileTypes: true });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  for (const typeEntry of types) {
    if (!typeEntry.isDirectory()) continue;
    const type = safeType(typeEntry.name);
    const directory = path.join(keysRoot, type);
    const files = await readdir(directory, { withFileTypes: true });

    for (const file of files) {
      if (!file.isFile() || !file.name.endsWith('.json')) continue;
      const encodedId = file.name.slice(0, -5);
      const id = Buffer.from(encodedId, 'base64url').toString('utf8');
      const json = await readFile(path.join(directory, file.name), 'utf8');
      keys.push({ type, id, json });
    }
  }

  return { creds, keys };
}

function sendResponse(ws, id, ok, result, error) {
  if (ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify({
    kind: 'response',
    id,
    ok,
    ...(ok ? { result } : { error: String(error?.message || error) })
  }));
}

async function handleRequest(ws, message) {
  const { id, op, payload } = message;
  if (typeof id !== 'string') return;

  try {
    if (op === 'snapshot') {
      const result = await enqueueWrite(() => createSnapshot());
      sendResponse(ws, id, true, result);
      return;
    }

    if (op === 'reset') {
      await enqueueWrite(async () => {
        await rm(AUTH_DIR, { recursive: true, force: true });
        await mkdir(AUTH_DIR, { recursive: true });
      });
      sendResponse(ws, id, true, { reset: true });
      return;
    }

    if (op === 'apply') {
      if (!payload || typeof payload.batchId !== 'string' || !Array.isArray(payload.changes)) {
        throw new Error('Invalid apply payload');
      }

      await enqueueWrite(async () => {
        await recoverJournal();
        const journal = JSON.stringify({
          batchId: payload.batchId,
          changes: payload.changes
        });
        await atomicWrite(JOURNAL_PATH, journal);
        await applyChanges(payload.changes);
        await unlink(JOURNAL_PATH);
      });

      sendResponse(ws, id, true, { batchId: payload.batchId });
      return;
    }

    throw new Error(`Unsupported operation: ${op}`);
  } catch (error) {
    sendResponse(ws, id, false, null, error);
  }
}

function connect() {
  if (stopping) return;
  const ws = new WebSocket(WS_URL, { handshakeTimeout: 15000 });

  ws.on('open', () => {
    ws.send(JSON.stringify({ kind: 'auth', token: A10S_TOKEN, role: 'a10s-storage' }));
  });

  ws.on('message', raw => {
    let message;
    try {
      message = JSON.parse(raw.toString());
    } catch {
      return;
    }

    if (message.kind === 'auth_ok') {
      console.log('[A10s] authenticated with cloud server');
      return;
    }

    if (message.kind === 'request') {
      void handleRequest(ws, message);
    }
  });

  ws.on('error', error => {
    console.error('[A10s] WebSocket error:', error.message);
  });

  ws.on('close', () => {
    if (stopping) return;
    console.log(`[A10s] disconnected; reconnecting in ${RECONNECT_DELAY_MS} ms`);
    setTimeout(connect, RECONNECT_DELAY_MS);
  });
}

await recoverJournal();
console.log(`[A10s] storage ready at ${AUTH_DIR}`);
connect();

process.on('SIGINT', () => {
  stopping = true;
  process.exit(0);
});
process.on('SIGTERM', () => {
  stopping = true;
  process.exit(0);
});
