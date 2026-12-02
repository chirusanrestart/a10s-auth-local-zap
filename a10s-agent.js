import "dotenv/config";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import WebSocket from "ws";

const WS_URL = process.env.WS_URL;
const A10S_TOKEN = process.env.A10S_TOKEN;
const DATA_DIR = path.resolve(process.env.DATA_DIR || "./data");
const STATE_FILE = path.join(DATA_DIR, "auth-state.json");
const AUTH_DIR = path.join(DATA_DIR, "auth");
const MIN_RECONNECT_MS = Number(process.env.RECONNECT_MIN_MS || 1000);
const MAX_RECONNECT_MS = Number(process.env.RECONNECT_MAX_MS || 30000);
const MAX_MESSAGE_BYTES = 8 * 1024 * 1024;

if (!WS_URL || !A10S_TOKEN) {
  console.error("Configuração ausente: defina WS_URL e A10S_TOKEN no .env.");
  process.exit(1);
}

if (
  !Number.isSafeInteger(MIN_RECONNECT_MS) ||
  !Number.isSafeInteger(MAX_RECONNECT_MS) ||
  MIN_RECONNECT_MS < 1 ||
  MAX_RECONNECT_MS < MIN_RECONNECT_MS
) {
  console.error("Configuração inválida: os intervalos de reconexão devem ser inteiros positivos e o máximo deve ser maior ou igual ao mínimo.");
  process.exit(1);
}

let parsedUrl;
try {
  parsedUrl = new URL(WS_URL);
} catch {
  console.error("WS_URL não é uma URL válida.");
  process.exit(1);
}

const isLocalHost = ["localhost", "127.0.0.1", "::1"].includes(parsedUrl.hostname);
if (parsedUrl.protocol !== "wss:" && !(parsedUrl.protocol === "ws:" && isLocalHost)) {
  console.error("WS_URL precisa usar WSS, exceto WS em localhost.");
  process.exit(1);
}

let state = { version: 1, creds: null, keys: {} };
let revision = 0;
let socket = null;
let stopping = false;
let reconnectDelay = MIN_RECONNECT_MS;
let reconnectTimer = null;
let writeQueue = Promise.resolve();

function log(message) {
  console.log(`[a10s-agent] ${message}`);
}

function send(message, target = socket) {
  if (!target || target.readyState !== WebSocket.OPEN) return false;
  target.send(JSON.stringify(message));
  return true;
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isSafeObjectKey(value) {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= 1024 &&
    value !== "__proto__" &&
    value !== "prototype" &&
    value !== "constructor";
}

function validateState(parsed) {
  if (!isPlainObject(parsed) || parsed.version !== 1) {
    throw new Error("formato de armazenamento inválido");
  }
  if (parsed.creds !== null && parsed.creds !== undefined && !isPlainObject(parsed.creds)) {
    throw new Error("formato de credenciais locais inválido");
  }
  if (!isPlainObject(parsed.keys)) {
    throw new Error("formato de chaves locais inválido");
  }

  const keys = {};
  for (const [type, entries] of Object.entries(parsed.keys)) {
    if (!isSafeObjectKey(type) || !isPlainObject(entries)) {
      throw new Error("grupo de chaves locais inválido");
    }
    const safeEntries = {};
    for (const [id, value] of Object.entries(entries)) {
      if (!isSafeObjectKey(id)) {
        throw new Error("identificador de chave local inválido");
      }
      safeEntries[id] = value;
    }
    keys[type] = safeEntries;
  }

  const storedRevision = parsed.revision ?? 0;
  if (!Number.isSafeInteger(storedRevision) || storedRevision < 0) {
    throw new Error("revisão local inválida");
  }

  return {
    state: { version: 1, creds: parsed.creds ?? null, keys },
    revision: storedRevision
  };
}


const AUTH_KEY_TYPES = [
  "app-state-sync-version",
  "sender-key-memory",
  "app-state-sync-key",
  "sender-key",
  "pre-key",
  "session",
  "lid-mapping",
  "device-list",
  "tctoken",
  "identity-key"
];

async function importBaileysAuth() {
  let entries;
  try {
    entries = await fs.readdir(AUTH_DIR, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }

  const credsPath = path.join(AUTH_DIR, "creds.json");
  let creds;
  try {
    creds = JSON.parse(await fs.readFile(credsPath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw new Error(`não foi possível ler ${credsPath}: ${error.message}`);
  }

  if (!isPlainObject(creds)) {
    throw new Error("creds.json da sessão Baileys possui formato inválido");
  }

  const keys = {};
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json") || entry.name === "creds.json") continue;

    const filename = entry.name;
    const type = AUTH_KEY_TYPES.find((candidate) => filename.startsWith(`${candidate}-`));
    if (!type) continue;

    const id = filename.slice(type.length + 1, -5);
    if (!isSafeObjectKey(id)) continue;

    const value = JSON.parse(await fs.readFile(path.join(AUTH_DIR, filename), "utf8"));
    if (!keys[type]) keys[type] = {};
    keys[type][id] = value;
  }

  return { version: 1, creds, keys };
}

async function loadState() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  let stateFileCreated = false;

  try {
    const raw = await fs.readFile(STATE_FILE, "utf8");
    const parsed = JSON.parse(raw);
    const loaded = validateState(parsed);
    state = loaded.state;
    revision = loaded.revision;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    state = { version: 1, creds: null, keys: {} };
    revision = 0;
    stateFileCreated = true;
  }

  const isEmptyState = state.creds === null && Object.keys(state.keys).length === 0;
  if (isEmptyState) {
    const imported = await importBaileysAuth();
    if (imported) {
      state = imported;
      revision = 0;
      await persistState();
      log("sessão Baileys importada de data/auth para auth-state.json.");
      return;
    }
  }

  if (stateFileCreated) await persistState();
  log("estado local carregado.");
}

async function persistState() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  const tempFile = `${STATE_FILE}.tmp`;
  const payload = JSON.stringify({ ...state, revision }, null, 2);
  await fs.writeFile(tempFile, payload, { encoding: "utf8", mode: 0o600 });
  await fs.chmod(tempFile, 0o600);
  await fs.rename(tempFile, STATE_FILE);
  await fs.chmod(STATE_FILE, 0o600);
}

function queuePersist() {
  writeQueue = writeQueue.catch(() => {}).then(persistState);
  return writeQueue;
}

function applyChanges(changes) {
  if (!Array.isArray(changes) || changes.length > 10000) {
    throw new Error("lista de alterações inválida");
  }

  const next = structuredClone(state);

  for (const change of changes) {
    if (!isPlainObject(change) || !["set", "delete"].includes(change.op)) {
      throw new Error("operação de alteração inválida");
    }

    if (change.scope === "creds") {
      if (change.op !== "set" || !isPlainObject(change.value)) {
        throw new Error("alteração de credenciais inválida");
      }
      next.creds = change.value;
      continue;
    }

    if (change.scope !== "keys" || !isSafeObjectKey(change.type) || !isSafeObjectKey(change.id)) {
      throw new Error("identificador de chave inválido");
    }

    if (!next.keys[change.type] || !isPlainObject(next.keys[change.type])) {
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

async function handleMessage(raw, sourceSocket) {
  if (sourceSocket !== socket || sourceSocket.readyState !== WebSocket.OPEN) return;

  if (Buffer.byteLength(raw) > MAX_MESSAGE_BYTES) {
    throw new Error("mensagem excedeu o limite permitido");
  }

  const message = JSON.parse(raw.toString());
  if (!isPlainObject(message) || typeof message.type !== "string") {
    throw new Error("formato de mensagem inválido");
  }

  if (message.type === "auth:ok") {
    reconnectDelay = MIN_RECONNECT_MS;
    log("servidor autenticou o agente.");
    send({
      type: "storage:snapshot",
      revision,
      state: structuredClone(state)
    }, sourceSocket);
    return;
  }

  if (message.type === "auth:error") {
    log("servidor recusou a autenticação; verifique A10S_TOKEN.");
    sourceSocket.close(4003, "authentication failed");
    return;
  }

  if (message.type === "storage:ready") {
    if (Number.isSafeInteger(message.revision) && message.revision >= 0) {
      revision = Math.max(revision, message.revision);
    }
    await queuePersist();
    log("sincronização inicial concluída.");
    return;
  }

  if (message.type === "storage:patch") {
    if (typeof message.id !== "string" || message.id.length === 0 || message.id.length > 128) {
      throw new Error("ID de sincronização inválido");
    }
    if (!Number.isSafeInteger(message.revision) || message.revision < 0) {
      throw new Error("revisão de sincronização inválida");
    }

    const previousState = state;
    const previousRevision = revision;

    try {
      applyChanges(message.changes);
      revision = Math.max(revision, message.revision);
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
    }, sourceSocket);
    return;
  }

  if (message.type === "storage:request_snapshot") {
    send({
      type: "storage:snapshot",
      revision,
      state: structuredClone(state)
    }, sourceSocket);
    return;
  }

  if (message.type === "server:ping") {
    send({ type: "agent:pong", at: Date.now() }, sourceSocket);
    return;
  }

  log(`mensagem ignorada: ${String(message.type || "sem tipo")}`);
}

function connect() {
  if (stopping || socket) return;

  log("conectando ao servidor da Nina...");
  const currentSocket = new WebSocket(WS_URL, {
    maxPayload: MAX_MESSAGE_BYTES,
    handshakeTimeout: 15000
  });
  socket = currentSocket;

  let messageQueue = Promise.resolve();

  currentSocket.on("open", () => {
    if (currentSocket !== socket || stopping) return;
    log("WebSocket conectado; autenticando.");
    send({ type: "auth", token: A10S_TOKEN, client: "a10s-auth-local-zap", protocol: 1 }, currentSocket);
  });

  currentSocket.on("message", (raw) => {
    messageQueue = messageQueue.then(() => handleMessage(raw, currentSocket)).catch((error) => {
      log(`mensagem rejeitada: ${error.message}`);
      if (currentSocket === socket && currentSocket.readyState === WebSocket.OPEN) {
        currentSocket.close(4002, "invalid message");
      }
    });
  });

  currentSocket.on("error", (error) => {
    log(`WebSocket: ${error.message}`);
  });

  currentSocket.on("close", (code) => {
    if (currentSocket !== socket) return;
    socket = null;
    log(`conexão encerrada (código ${code}).`);
    if (stopping || reconnectTimer) return;

    const delay = reconnectDelay;
    reconnectDelay = Math.min(reconnectDelay * 2, MAX_RECONNECT_MS);
    log(`nova tentativa em ${delay} ms.`);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  });
}

async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  log(`recebido ${signal}; salvando estado local.`);

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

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
