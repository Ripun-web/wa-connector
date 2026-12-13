# RB WhatsApp Manager Ultimate 2.0

**By RB Developments · MIT License**

An all-in-one Railway deployment. The dashboard file is `index.php` and is served directly by the Node.js/Express app at the Railway root URL. No cPanel, PHP runtime, browser API-key entry, dashboard PIN, manual environment variables, or source editing is needed.

## Deploy and use

1. Deploy this GitHub repository to Railway.
2. Generate a public domain for the service.
3. For WhatsApp session persistence, attach a Railway Volume mounted at `/data`. This is a one-time Railway platform action; Railway does not let this repository safely create/attach a persistent volume to your account automatically.
4. Open the Railway domain. The dashboard loads at `/` (also available as `/index.php`).
5. Press **Start connection**, then scan the QR from WhatsApp → Linked devices → Link a device. Or use the pairing-code panel.

No environment variables are required. The app generates its own private dashboard session signing secret on first boot and stores it in `/data/data/.dashboard-access`. Keep the mounted volume; deleting it loses both the WhatsApp session and this generated secret. The default auth and data paths are `/data/auth` and `/data/data`.

## Important access warning

There is deliberately no login screen. Anyone who can open your public Railway domain can access the dashboard and its messaging controls. Do not share the URL publicly; if you need public hosting, place the service behind an access gateway or add proper user authentication before sharing it. The automatically issued HttpOnly browser cookie avoids manual token entry; it is not a substitute for restricting who can visit the site.

Direct REST API requests can optionally use `X-API-Key` if `RB_API_SECRET` is configured. Dashboard requests use the same-origin HttpOnly session cookie. Never publish session files or backup responses.

## Included functionality

- QR and phone-number pairing-code connection.
- Reconnection and session reset controls.
- Text, image, document, video, audio, location and caption sending.
- Contacts import/export and consent-based CSV campaigns (maximum 50 rows per run).
- Group information, chats, message history, logs, metrics and health checks.
- Session backup/restore endpoints.

## REST API

Public diagnostics: `GET /health`, `GET /status`, `GET /version`, `GET /info`, `GET /metrics`, `GET /uptime`.

Dashboard-session protected: `GET /qr`, `GET /qr-image`, `POST /connect`, `POST /pair`, `POST /disconnect`, `POST /reconnect`, `POST /reset`, `GET /connection-info`, `POST /send-message`, `POST /send-media`, `POST /send-image`, `POST /send-document`, `POST /send-video`, `POST /send-audio`, `POST /send-location`, `GET /contacts`, `POST /contacts/import`, `GET /contacts/export`, `GET /groups`, `GET /groups/:id`, `GET /groups/:id/participants`, `GET /messages`, `GET /messages/:id`, `GET /chats`, `GET /chats/:id`, `GET /session`, `GET /logs`, `GET /statistics`, `POST /session/backup`, `POST /session/restore`, `POST /campaigns/send`.

CSV campaign columns: `phone,consent,message`. Only rows with explicit `yes`, `true`, `1`, or `y` consent are messaged. Maximum 50 recipients per request. WhatsApp socket acceptance is not a delivery/read receipt.

## Platform and limitations

- Railway supplies `PORT`; Express binds to `0.0.0.0`.
- Use one replica for a single WhatsApp session.
- A persistent Railway Volume is required to preserve sessions across redeploys/restarts.
- Baileys uses the unofficial WhatsApp Web protocol; it is not Meta's official WhatsApp Business Platform. Follow WhatsApp rules and message only opted-in recipients.
- Media upload is currently JSON base64, bounded by `MAX_MEDIA_MB` (default 50 MB).

## Local checks

```bash
npm install
npm run check
npm start
```
