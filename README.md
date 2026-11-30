# A10s Auth Local Zap

Remote MultiFile-style Baileys auth storage.

- **Cloud server:** runs Baileys and keeps the complete Signal key map in RAM.
- **A10s agent:** connects outbound to the cloud server over WebSocket and persists auth JSON files locally.
- **Sync:** one full snapshot at startup; after that, only changed credentials/keys are sent to the A10s.
- **No SQLite or external database.**

The A10s agent initiates the WebSocket connection, so it does not need an inbound public port. The cloud server must expose its WebSocket endpoint.

## Runtime

Requires Node.js 20 or newer. The project pins Baileys to **7.0.0-rc13**, matching the Nina Bot version selected previously.

## Install

```bash
npm install
cp .env.example .env
```

Set the same strong `A10S_TOKEN` on both processes. The A10s agent defaults to `wss://nina-bot.hostless.app/storage`; override `WS_URL` only if the public server address changes.

## Cloud server

Set `PORT` to the public HTTP port provided by the host. Set `PUBLIC_WS_URL` only on the A10s.

```bash
npm start
```

The server exposes:
- `GET /health`
- `GET /ready`
- WebSocket endpoint `/storage`

Baileys starts only after the A10s agent authenticates and the initial snapshot has loaded.

## A10s

The default `WS_URL` is `wss://nina-bot.hostless.app/storage`. Set `A10S_TOKEN` to exactly the same secret configured on the cloud server.

```bash
npm run a10s
```

The default local auth directory is `./auth-data`. Keep this directory private and persistent.

## Important consistency rules

- The A10s stores the exact JSON strings received from the server. It does not parse or re-serialize Baileys values.
- The cloud server uses Baileys `BufferJSON.replacer/reviver` at the serialization boundary.
- Key writes are batched and acknowledged only after the A10s has journaled and applied them.
- A key-store `set()` does not resolve before persistence is acknowledged.
- The server's in-memory key map handles `get()` calls; normal reads do not cross the network.
- A fresh cloud process must load one complete snapshot before starting Baileys. After startup, only deltas are transferred.

## Browser login panel

This repository's current server code only prints a QR code in the terminal. It does **not** yet contain the Nina Bot browser pairing/login page. Keep the existing Nina Bot login panel and its separate `PAIRING_ACCESS_TOKEN` when integrating this storage service; do not reuse `A10S_TOKEN` for browser login.

## Security

Auth files contain long-lived private session material. Never commit `.env`, `auth-data/`, QR codes, or auth snapshots. Use TLS (`wss://`) whenever the connection crosses an untrusted network. Do not expose the storage endpoint without a strong token.
