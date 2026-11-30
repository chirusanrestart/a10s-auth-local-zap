import 'dotenv/config';
import { createServer } from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import makeWASocket, { DisconnectReason } from '@whiskeysockets/baileys';
import qrcode from 'qrcode-terminal';
import pino from 'pino';
import { WebSocket, WebSocketServer } from 'ws';
import { RemoteAuthStore } from './remote-auth-store.js';

const PORT = Number(process.env.PORT || 8080);
const A10S_TOKEN = process.env.A10S_TOKEN;
const WS_PATH = process.env.WS_PATH || '/storage';
const AGENT_WAIT_TIMEOUT_MS = Number(process.env.AGENT_WAIT_TIMEOUT_MS || 0);

if (!A10S_TOKEN || A10S_TOKEN.length < 24) {
  throw new Error('Set A10S_TOKEN to a random secret of at least 24 characters');
}

const logger = pino({ level: process.env.LOG_LEVEL || 'info' });
const pendingRequests = new Map();
const agentWaiters = [];
let activeAgent = null;
let baileysStarted = false;
let reconnectTimer = null;
let currentSocket = null;
let authState = null;
let saveAuthCreds = null;

function tokenMatches(received) {
  if (typeof received !== 'string') return false;
  const expected = Buffer.from(A10S_TOKEN);
  const actual = Buffer.from(received);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function waitForAgent() {
  if (activeAgent?.readyState === WebSocket.OPEN) {
    return Promise.resolve(activeAgent);
  }

  return new Promise((resolve, reject) => {
    const waiter = { resolve, reject };
    agentWaiters.push(waiter);

    if (AGENT_WAIT_TIMEOUT_MS > 0) {
      waiter.timer = setTimeout(() => {
        const index = agentWaiters.indexOf(waiter);
        if (index >= 0) agentWaiters.splice(index, 1);
        reject(new Error('Timed out waiting for the A10s storage agent'));
      }, AGENT_WAIT_TIMEOUT_MS);
    }
  });
}

function releaseAgentWaiters(ws) {
  while (agentWaiters.length) {
    const waiter = agentWaiters.shift();
    if (waiter.timer) clearTimeout(waiter.timer);
    waiter.resolve(ws);
  }
}

async function requestAgent(op, payload = {}) {
  for (;;) {
    const ws = await waitForAgent();
    if (ws.readyState !== WebSocket.OPEN) continue;

    const id = randomUUID();
    try {
      const response = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingRequests.delete(id);
          reject(new Error('A10s request timed out; retrying'));
        }, 15000);

        pendingRequests.set(id, {
          ws,
          resolve: value => {
            clearTimeout(timer);
            resolve(value);
          },
          reject: error => {
            clearTimeout(timer);
            reject(error);
          }
        });

        ws.send(JSON.stringify({ kind: 'request', id, op, payload }), error => {
          if (error) {
            pendingRequests.delete(id);
            clearTimeout(timer);
            reject(error);
          }
        });
      });

      if (!response.ok) {
        throw new Error(`A10s operation failed: ${response.error || op}`);
      }
      return response.result;
    } catch (error) {
      if (error.message?.includes('A10s operation failed')) throw error;
      logger.warn({ op, error: error.message }, 'A10s request interrupted; waiting for reconnection');
    }
  }
}

const remoteStore = new RemoteAuthStore(requestAgent);

const httpServer = createServer((request, response) => {
  if (request.url === '/health') {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ ok: true, service: 'a10s-auth-local-zap' }));
    return;
  }

  if (request.url === '/ready') {
    const ready = Boolean(activeAgent && baileysStarted);
    response.writeHead(ready ? 200 : 503, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ ready, storage: Boolean(activeAgent), baileys: baileysStarted }));
    return;
  }

  response.writeHead(404);
  response.end('Not found');
});

const webSocketServer = new WebSocketServer({ noServer: true });

httpServer.on('upgrade', (request, socket, head) => {
  const pathname = new URL(request.url, 'http://localhost').pathname;
  if (pathname !== WS_PATH) {
    socket.destroy();
    return;
  }

  webSocketServer.handleUpgrade(request, socket, head, ws => {
    webSocketServer.emit('connection', ws, request);
  });
});

webSocketServer.on('connection', ws => {
  let authenticated = false;

  const authTimer = setTimeout(() => {
    if (!authenticated) ws.close(4001, 'Authentication required');
  }, 10000);

  ws.on('message', raw => {
    let message;
    try {
      message = JSON.parse(raw.toString());
    } catch {
      ws.close(4002, 'Invalid JSON');
      return;
    }

    if (!authenticated) {
      if (message.kind !== 'auth' || message.role !== 'a10s-storage' || !tokenMatches(message.token)) {
        ws.close(4003, 'Unauthorized');
        return;
      }

      authenticated = true;
      clearTimeout(authTimer);

      if (activeAgent && activeAgent !== ws && activeAgent.readyState === WebSocket.OPEN) {
        activeAgent.close(4004, 'Replaced by a new A10s connection');
      }

      activeAgent = ws;
      ws.send(JSON.stringify({ kind: 'auth_ok' }));
      releaseAgentWaiters(ws);
      logger.info('A10s storage agent authenticated');
      return;
    }

    if (message.kind !== 'response' || typeof message.id !== 'string') return;
    const pending = pendingRequests.get(message.id);
    if (!pending || pending.ws !== ws) return;

    pendingRequests.delete(message.id);
    pending.resolve(message);
  });

  ws.on('close', () => {
    clearTimeout(authTimer);

    if (activeAgent === ws) {
      activeAgent = null;
      logger.warn('A10s storage agent disconnected');
    }

    for (const [id, pending] of pendingRequests) {
      if (pending.ws === ws) {
        pendingRequests.delete(id);
        pending.reject(new Error('A10s connection closed'));
      }
    }
  });

  ws.on('error', error => {
    logger.warn({ error: error.message }, 'Storage WebSocket error');
  });
});

async function connectBaileys() {
  if (currentSocket || reconnectTimer) return;

  try {
    if (!authState) {
      const loaded = await remoteStore.load();
      authState = loaded.state;
      saveAuthCreds = loaded.saveCreds;
    }

    const sock = makeWASocket({
      auth: authState,
      logger,
      markOnlineOnConnect: false,
      syncFullHistory: false
    });

    currentSocket = sock;

    sock.ev.on('creds.update', () => {
      void saveAuthCreds().catch(error => {
        logger.error({ error: error.message }, 'Failed to persist Baileys credentials');
      });
    });

    sock.ev.on('connection.update', update => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        console.log('\n[WhatsApp] Scan this QR code with the linked device:');
        qrcode.generate(qr, { small: true });
      }

      if (connection === 'open') {
        baileysStarted = true;
        logger.info('Baileys connected to WhatsApp');
      }

      if (connection === 'close') {
        baileysStarted = false;
        currentSocket = null;

        const statusCode = lastDisconnect?.error?.output?.statusCode;
        if (statusCode === DisconnectReason.loggedOut) {
          logger.error('WhatsApp session logged out; manual relinking is required');
          return;
        }

        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          void connectBaileys();
        }, 3000);
      }
    });

    sock.ev.on('messages.upsert', ({ messages, type }) => {
      logger.info({ count: messages.length, type }, 'WhatsApp messages received');
      // Nina Bot command handling can be attached here.
    });
  } catch (error) {
    currentSocket = null;
    logger.error({ error: error.message }, 'Baileys startup failed');

    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void connectBaileys();
    }, 5000);
  }
}

httpServer.listen(PORT, '0.0.0.0', async () => {
  logger.info({ port: PORT, path: WS_PATH }, 'HTTP and storage WebSocket server listening');

  try {
    await waitForAgent();
    await connectBaileys();
  } catch (error) {
    logger.error({ error: error.message }, 'Startup failed');
  }
});

process.on('SIGINT', () => {
  currentSocket?.end?.();
  activeAgent?.close();
  httpServer.close(() => process.exit(0));
});

process.on('SIGTERM', () => {
  currentSocket?.end?.();
  activeAgent?.close();
  httpServer.close(() => process.exit(0));
});
