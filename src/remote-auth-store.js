import {
  BufferJSON,
  initAuthCreds,
  proto
} from '@whiskeysockets/baileys';
import { randomUUID } from 'node:crypto';

function parseStoredJson(json) {
  return JSON.parse(json, BufferJSON.reviver);
}

function serializeBaileysValue(value) {
  return JSON.stringify(value, BufferJSON.replacer);
}

function mapKey(type, id) {
  return `${type}\u0000${id}`;
}

export class RemoteAuthStore {
  constructor(request) {
    this.request = request;
    this.creds = null;
    this.keyCache = new Map();
    this.writeQueue = Promise.resolve();

    this.keys = {
      get: async (type, ids) => {
        await this.writeQueue;
        const result = {};

        for (const id of ids) {
          let value = this.keyCache.has(mapKey(type, id))
            ? this.keyCache.get(mapKey(type, id))
            : null;
          if (type === 'app-state-sync-key' && value) {
            value = proto.Message.AppStateSyncKeyData.fromObject(value);
          }
          result[id] = value;
        }

        return result;
      },

      set: data => this.enqueue(async () => {
        const changes = [];
        const memoryUpdates = [];

        for (const type of Object.keys(data)) {
          const entries = data[type] || {};

          for (const id of Object.keys(entries)) {
            const value = entries[id];
            const json = value == null ? null : serializeBaileysValue(value);

            changes.push({ kind: 'key', type, id, json });
            memoryUpdates.push({ type, id, value });
          }
        }

        if (changes.length === 0) return;

        const batchId = randomUUID();
        await this.request('apply', { batchId, changes });

        for (const update of memoryUpdates) {
          const key = mapKey(update.type, update.id);
          if (update.value == null) this.keyCache.delete(key);
          else this.keyCache.set(key, update.value);
        }
      })
    };
  }

  enqueue(task) {
    const operation = this.writeQueue.then(task);
    this.writeQueue = operation.catch(() => {});
    return operation;
  }

  async load() {
    const snapshot = await this.request('snapshot');

    this.creds = snapshot.creds
      ? parseStoredJson(snapshot.creds)
      : initAuthCreds();

    this.keyCache.clear();

    for (const entry of snapshot.keys || []) {
      const value = parseStoredJson(entry.json);
      this.keyCache.set(mapKey(entry.type, entry.id), value);
    }

    if (!snapshot.creds) {
      await this.saveCreds();
    }

    console.log(`[Auth] loaded ${this.keyCache.size} keys into server RAM`);
    return {
      state: {
        creds: this.creds,
        keys: this.keys
      },
      saveCreds: () => this.saveCreds()
    };
  }

  saveCreds() {
    return this.enqueue(async () => {
      const json = serializeBaileysValue(this.creds);
      await this.request('apply', {
        batchId: randomUUID(),
        changes: [{ kind: 'creds', json }]
      });
    });
  }

  clear() {
    return this.enqueue(async () => {
      const changes = [];
      for (const composite of this.keyCache.keys()) {
        const [type, id] = composite.split('\u0000');
        changes.push({ kind: 'key', type, id, json: null });
      }

      if (changes.length) {
        await this.request('apply', {
          batchId: randomUUID(),
          changes
        });
      }

      this.keyCache.clear();
    });
  }
}
