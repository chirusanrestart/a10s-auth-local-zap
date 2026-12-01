import "dotenv/config";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import WebSocket from "ws";

const WS_URL = process.env.WS_URL;
const A10S_TOKEN = process.env.A10S_TOKEN;
const DATA_DIR = path.resolve(process.env.DATA_DIR || "./data");
const STATE_FILE = path.join(DATA_DIR, "auth-state.json");
const MIN_RECONNECT_MS = Number(process.env.RECONNECT_MIN_MS || 1000);
const MAX_RECONNECT_MS = Number(process.env.RECONNECT_MAX_MS || 30000);
const MAX_MESSAGE_BYTES = 8 * 1024 * 1024;

if (!WS_URL || !A10S_TOKEN) {
  console.error("Configuração ausente: defina WS_URL e A10S_TOKEN no .env.");
  process.exit(1);
}

const parsedUrl = new URL(WS_URL);
if (parsedUrl.protocol !== "wss:" && parsedUrl.hostname !== "localhost" && parsedUrl.hostname !== "127.0.0.1") {
  console.error("WS_URL precisa usar WSS, exceto em testes locais.");
  process.exit(1);
}

let state = { version: 1, creds: null, keys: {} };
let revision = 0;
let socket = null;
let stopping = false;
let reconnectDelay = MIN_RECONNECT_MS;
let writeQueue = Promise.resolve();
let messageQueue = Promise.resolve();

function log(message) {
  console.log(`[a10s-agent] ${message}`);
}

function send(message) {
  if (!socket || socket.readyState !== WebSocket.OPEN) return false;
  socket.send(JSON.stringify(message));
  return true;
}

async function loadState() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  try {
    const raw = await fs.readFile(STATE_FILE, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed?.version !== 1 || typeof parsed.keys !== "object" || parsed.keys === null || Array.isArray(parsed.keys)) {
      throw new Error("formato de armazenamento inválido");
    }
    state = {
      version: 1,
      creds: parsed.creds ?? null,
      keys: parsed.keys
    };
    revision = Number.isSafeInteger(parsed.revision) ? parsed.revision : 0;
    log("estado local carregado.");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    await persistState();
    log("armazenamento inicial criado.");
  }
}

async function persistState() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  const tempFile = `${STATE_FILE}.tmp`;
  const payload = JSON.stringify({ ...state, revision }, null, 2);
  await fs.writeFile(tempFile, payload, { encoding: "utf8", mode: 0o600 });
  await fs.rename(tempFile, STATE_FILE);
  await fs.chmod(STATE_FILE, 0o600);
}

function queuePersist() {
  writeQueue = writeQueue.catch(() => {}).then(persistState);
  return writeQueue;
}

function isSafeObjectKey(value) {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= 1024 &&
    value !== "__proto__" &&
    value !== "prototype" &&
    value !== "constructor";
}

function applyChanges(changes) {
  if (!Array.isArray(changes) || changes.length > 10000) {
    throw new Error("lista de alterações inválida");
  }

  const next = structuredClone(state);

  for (const change of changes) {
    if (!change || !["set", "delete"].includes(change.op)) {
      throw new Error("operação de alteração inválida");
    }

    if (change.scope === "creds") {
      if (change.op !== "set" || !change.value || typeof change.value !== "object" || Array.isArray(change.value)) {
        throw new Error("alteração de credenciais inválida");
      }
      next.creds = change.value;
      continue;
    }

    if (change.scope !== "keys" || !isSafeObjectKey(change.type) || !isSafeObjectKey(change.id)) {
      throw new Error("identificador de chave inválido");
    }

    if (!next.keys[change.type] || typeof next.keys[change.type] !== "object" || Array.isArray(next.keys[change.type])) {
      next.keys[change.type] = {};
    }

    if (change.op === "set") {
      if (!Object.hasOwn(change, "value")) throw new Error("valor da chave ausente");
      next.keys[change.type][change.id] = change.value;
    } else {
      delete next.keys[change.type][change.id];
      if (Object.keys(next.keys[change.type]).length === 0) {
        delete next.keys[change.type];
      }
    }
  }

  state = next;
}

async function handleMessage(raw) {
  if (Buffer.byteLength(raw) > MAX_MESSAGE_BYTES) {
    throw new Error("mensagem excedeu o limite permitido");
  }

  const message = JSON.parse(raw.toString());

  if (message.type === "auth:ok") {
    reconnectDelay = MIN_RECONNECT_MS;
    log("servidor autenticou o agente.");
    send({
      type: "storage:snapshot",
      revision,
      state: structuredClone(state)
    });
    return;
  }

  if (message.type === "auth:error") {
    log("servidor recusou a autenticação; verifique A10S_TOKEN.");
    socket?.close(4003, "authentication failed");
    return;
  }

  if (message.type === "storage:ready") {
    if (Number.isSafeInteger(message.revision)) revision = Math.max(revision, message.revision);
    await queuePersist();
    log("sincronização inicial concluída.");
    return;
  }

  if (message.type === "storage:patch") {
    if (typeof message.id !== "string" || message.id.length > 128) {
      throw new Error("ID de sincronização inválido");
    }

    const previousState = state;
    const previousRevision = revision;

    try {
      applyChanges(message.changes);
      if (Number.isSafeInteger(message.revision)) revision = Math.max(revision, message.revision);
      await queuePersist();
    } catch (error) {
      state = previousState;
      revision = previousRevision;
      throw error;
    }

    send({
      type: "storage:ack",
      id: message.id,
      revision
    });
    return;
  }

  if (message.type === "storage:request_snapshot") {
    send({
      type: "storage:snapshot",
      revision,
      state: structuredClone(state)
    });
    return;
  }

  if (message.type === "server:ping") {
    send({ type: "agent:pong", at: Date.now() });
    return;
  }

  log(`mensagem ignorada: ${String(message.type || "sem tipo")}`);
}

function connect() {
  if (stopping) return;

  log("conectando ao servidor da Nina...");
  socket = new WebSocket(WS_URL, {
    maxPayload: MAX_MESSAGE_BYTES,
    handshakeTimeout: 15000
  });

  socket.on("open", () => {
    log("WebSocket conectado; autenticando.");
    send({ type: "auth", token: A10S_TOKEN, client: "a10s-auth-local-zap", protocol: 1 });
  });

  socket.on("message", (raw) => {
    messageQueue = messageQueue.then(() => handleMessage(raw)).catch((error) => {
      log(`mensagem rejeitada: ${error.message}`);
      socket?.close(4002, "invalid message");
    });
  });

  socket.on("error", (error) => {
    log(`WebSocket: ${error.message}`);
  });

  socket.on("close", (code) => {
    log(`conexão encerrada (código ${code}).`);
    socket = null;
    if (stopping) return;

    const delay = reconnectDelay;
    reconnectDelay = Math.min(reconnectDelay * 2, MAX_RECONNECT_MS);
    log(`nova tentativa em ${delay} ms.`);
    sleep(delay).then(() => connect());
  });
}

async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  log(`recebido ${signal}; salvando estado local.`);
  try {
    await queuePersist();
  } catch (error) {
    console.error("Falha ao salvar estado:", error);
    process.exitCode = 1;
  }
  socket?.close(1000, "agent shutdown");
  setTimeout(() => process.exit(), 250).unref();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

await loadState();
connect();
