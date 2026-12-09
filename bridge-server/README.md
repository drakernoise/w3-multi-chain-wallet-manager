# Gravity bridge server

Relays end-to-end encrypted messages between two Gravity Wallet devices that
share a session code: pairing a phone for remote signing, and moving accounts
from one device to another. It keeps no state beyond the open connections and
cannot read what it relays, because the devices encrypt everything with a key
derived between them.

The clients reach it at `https://gravity-bridge.drakernoise.com`, set in
`packages/shared/config/bridgeConfig.ts`.

## Run

```bash
npm ci
npm test       # two real clients against a local server
npm start      # listens on $PORT, 3030 by default
```

## Deploy

`docker compose up -d --build` publishes the server on `127.0.0.1:3031`. A
reverse proxy terminates TLS and must pass the WebSocket upgrade:

```nginx
location / {
    proxy_pass http://127.0.0.1:3031;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```

`GET /health` answers `{"status":"ok"}`.

## Protocol

| Event | Sent by | Effect |
|---|---|---|
| `bridge_join` | both devices | Joins the session; a device that sends a public key is introduced to the peer with `bridge_signer_ready`. A device transfer allows one sender and one receiver. |
| `bridge_request` / `bridge_response` | requester / signer | Encrypted signing request and its answer. |
| `bridge_validate_pin` | signer | Encrypted pairing PIN. |
| `bridge_sync_accounts` / `bridge_sync_ack` | sender / receiver | Encrypted account transfer and its acknowledgement. |
