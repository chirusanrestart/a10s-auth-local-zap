import "dotenv/config";
import fs from "node:fs/promises";
import path from "node:path";
import WebSocket from "ws";
import makeWASocket, { Browsers, BufferJSON, fetchLatestWaWebVersion, initAuthCreds, proto } from "@whiskeysockets/baileys";
import { createInterface } from "node:readline/promises";
import pino from "pino";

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
let localSocket = null;
let stopping = false;
let handingOff = false;
let reconnectDelay = MIN_RECONNECT_MS;
let reconnectTimer = null;
let localReconnectTimer = null;
let writeQueue = Promise.resolve();
let localLogger = null;
let pairingPhoneNumber = null;

function log(message) {
  console.log("[a10s-agent] " + message);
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

function encode(value) {
  return JSON.parse(JSON.stringify(value, BufferJSON.replacer));
}

function decode(value) {
  return JSON.parse(JSON.stringify(value), BufferJSON.reviver);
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

async function loadState() {
  await fs.mkdir(DATA_DIR, { recursive: true });

  try {
    const raw = await fs.readFile(STATE_FILE, "utf8");
    const parsed = JSON.parse(raw);
    const loaded = validateState(parsed);
    state = loaded.state;
    revision = loaded.revision;
    log("estado local carregado.");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    state = { version: 1, creds: null, keys: {} };
    revision = 0;
    log("nenhuma sessão local encontrada; uma sessão nova será criada no A10s.");
  }

  if (!state.creds) {
    state = { version: 1, creds: encode(initAuthCreds()), keys: {} };
    revision = 0;
    await persistState();
    log("credenciais novas inicializadas localmente.");
  }
}

async function persistState() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  const tempFile = STATE_FILE + ".tmp";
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

function createLocalKeyStore() {
  return {
    get: async (type, ids) => {
      const result = {};
      for (const id of ids) {
        let value = state.keys[type]?.[id];
        if (value !== undefined) value = decode(value);
        if (type === "app-state-sync-key" && value) {
          value = proto.Message.AppStateSyncKeyData.create(value);
        }
        result[id] = value;
      }
      return result;
    },
    set: async (data) => {
      const next = structuredClone(state);
      for (const [type, entries] of Object.entries(data || {})) {
        if (!next.keys[type]) next.keys[type] = {};
        for (const [id, value] of Object.entries(entries || {})) {
          if (value == null) {
            delete next.keys[type][id];
          } else {
            next.keys[type][id] = encode(value);
          }
        }
        if (Object.keys(next.keys[type]).length === 0) delete next.keys[type];
      }
      state = next;
      await queuePersist();
    }
  };
}

function scheduleLocalReconnect() {
  if (stopping || handingOff || localReconnectTimer) return;
  localReconnectTimer = setTimeout(() => {
    localReconnectTimer = null;
    startLocalBaileys();
  }, 3000);
  localReconnectTimer.unref?.();
}

async function startLocalBaileys() {
  if (stopping || handingOff || localSocket) return;

  let version;
  try {
    const latest = await fetchLatestWaWebVersion();
    version = latest.version;
    if (!Array.isArray(version) || version.length !== 3 || version.some((part) => !Number.isInteger(part))) {
      throw new Error("versão do WhatsApp Web inválida");
    }
    log("versão atual do WhatsApp Web: " + version.join("."));
  } catch (error) {
    console.error("[a10s-agent] não foi possível obter a versão atual do WhatsApp Web:", error.message);
    scheduleLocalReconnect();
    return;
  }

  if (stopping || handingOff || localSocket) return;

  const creds = decode(state.creds);
  const keys = createLocalKeyStore();
  localLogger ||= pino({ level: process.env.LOG_LEVEL || "silent" });

  log("iniciando Baileys local no A10s para criar/vincular a sessão.");
  const currentSocket = makeWASocket({
    auth: { creds, keys },
    version,
    logger: localLogger,
    browser: Browsers.ubuntu("Chrome"),
    printQRInTerminal: false,
    syncFullHistory: false,
    markOnlineOnConnect: false
  });
  localSocket = currentSocket;

  currentSocket.ev.on("creds.update", (update) => {
    Object.assign(creds, update);
    state.creds = encode(creds);
    void queuePersist().catch((error) => {
      console.error("[a10s-agent] falha ao salvar credenciais locais:", error.message);
    });
  });

  currentSocket.ev.on("connection.update", async ({ connection, qr, lastDisconnect }) => {
    if (currentSocket !== localSocket) return;

    // O pareamento é exclusivamente por código numérico solicitado no terminal.
    if (qr) {
      log("evento de QR ignorado; use o código numérico exibido no terminal.");
    }

    if (connection === "open") {
      log("WhatsApp conectado no A10s; salvando a sessão antes da transferência.");
      state.creds = encode(creds);
      if (creds.registered !== true) {
        log("a conexão abriu, mas o Baileys ainda não marcou as credenciais como registradas; transferência cancelada.");
        currentSocket.end(new Error("credenciais ainda não registradas"));
        return;
      }
      handingOff = true;
      try {
        await queuePersist();
        currentSocket.end(new Error("handoff para Hostless"));
      } catch (error) {
        handingOff = false;
        console.error("[a10s-agent] falha ao persistir a sessão:", error.message);
        currentSocket.end(error);
      }
      return;
    }

    if (connection === "close") {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const reason = lastDisconnect?.error?.message || "motivo não informado";
      if (currentSocket === localSocket) localSocket = null;

      if (handingOff) {
        log("Baileys local encerrado; transferindo a sessão para o Hostless.");
        handingOff = false;
        connect();
        return;
      }

      log("conexão Baileys local encerrada. Código: " + (statusCode ?? "desconhecido") + ". Motivo: " + reason);
      if (statusCode === 401) {
        log("a sessão local foi recusada. Não será enviada ao Hostless; confira o pareamento.");
        return;
      }
      scheduleLocalReconnect();
    }
  });

  // Aguarda a conexão inicial e registra os eventos antes de solicitar o código.
  const pairingRequestTimer = setTimeout(() => {
    if (currentSocket !== localSocket || stopping || handingOff) return;
    void currentSocket.requestPairingCode(pairingPhoneNumber)
      .then((pairingCode) => {
        if (currentSocket !== localSocket || stopping || handingOff) return;
        console.log("\n========================================");
        console.log("[a10s-agent] CÓDIGO DE PAREAMENTO: " + pairingCode);
        console.log("Digite esse código em WhatsApp > Aparelhos conectados > Conectar com número de telefone.");
        console.log("========================================\n");
      })
      .catch((error) => {
        if (currentSocket !== localSocket || stopping) return;
        console.error("[a10s-agent] Não foi possível gerar o código de pareamento:", error.message);
      });
  }, 5000);
  pairingRequestTimer.unref?.();
}

function connect() {
  if (stopping || socket) return;

  if (!state.creds || state.creds.registered !== true) {
    log("aguardando o pareamento local no A10s; Hostless ainda não será conectado.");
    return;
  }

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
      log("mensagem rejeitada: " + error.message);
      if (currentSocket === socket && currentSocket.readyState === WebSocket.OPEN) {
        currentSocket.close(4002, "invalid message");
      }
    });
  });

  currentSocket.on("error", (error) => {
    log("WebSocket: " + error.message);
  });

  currentSocket.on("close", (code) => {
    if (currentSocket !== socket) return;
    socket = null;
    log("conexão encerrada (código " + code + ").");
    if (stopping || reconnectTimer) return;

    const delay = reconnectDelay;
    reconnectDelay = Math.min(reconnectDelay * 2, MAX_RECONNECT_MS);
    log("nova tentativa em " + delay + " ms.");
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  });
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
    log("sincronização inicial concluída; Hostless assumiu a sessão.");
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

  log("mensagem ignorada: " + String(message.type || "sem tipo"));
}

async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  log("recebido " + signal + "; salvando estado local.");

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (localReconnectTimer) {
    clearTimeout(localReconnectTimer);
    localReconnectTimer = null;
  }

  try {
    await queuePersist();
  } catch (error) {
    console.error("Falha ao salvar estado:", error);
    process.exitCode = 1;
  }

  localSocket?.end(new Error("agent shutdown"));
  socket?.close(1000, "agent shutdown");
  setTimeout(() => process.exit(), 500).unref();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

async function askPairingPhoneNumber() {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    while (true) {
      const answer = (await rl.question("Digite o número do WhatsApp com código do país (somente números): ")).trim();
      const digits = answer.replace(/\D/g, "");
      if (digits.length >= 8 && digits.length <= 15) {
        pairingPhoneNumber = digits;
        return;
      }
      console.log("Número inválido. Informe de 8 a 15 dígitos, incluindo o código do país.");
    }
  } finally {
    rl.close();
  }
}

await loadState();

if (state.creds.registered === true) {
  log("sessão já registrada encontrada; não será solicitado novo pareamento.");
  connect();
} else {
  await askPairingPhoneNumber();
  startLocalBaileys();
}
