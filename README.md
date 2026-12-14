# RB WhatsApp Manager Ultimate 2.1

**RB Developments · Node.js + Express + Baileys · MIT**

Animated responsive WhatsApp control room with a REST API and browser API Explorer. `index.php` is static HTML/CSS/JavaScript served by Express; PHP is not required.

## Quick start — Ubuntu / Linux / Chrome
1. Install Node.js 20 or newer.
2. Clone this repository.
3. Run `npm install`.
4. Run `npm start`.
5. Open `http://localhost:3000` in Chrome.

The app loads configuration automatically from the tracked `.env` file. No Railway Variables screen is needed for the checked-in defaults.

## Railway deployment
1. Connect this repository to Railway and deploy using the included Dockerfile.
2. Generate a public domain.
3. Attach a persistent Railway Volume mounted at `/data` if WhatsApp login must survive redeploys and restarts.
4. Open the public domain and sign in with the shared PIN in `.env`.

**Security warning:** Railway will read a tracked `.env` file from the repository. The shared PIN is visible to anyone who can read this public repository. It is not private authentication. Use a private repository and proper authentication for production. Anyone with dashboard access can send messages, disconnect or reset the one shared WhatsApp session.

## Dashboard modules
- Overview and live connection status
- QR and phone-number pairing-code connection
- Text and media sending
- Contacts import/export
- Consent-based CSV campaigns (maximum 50 recipients per run)
- Groups, chats and message history
- API Explorer, logs, statistics and system health
- Session backup and restore

## REST API
Public diagnostics: `GET /health`, `GET /status`, `GET /version`, `GET /info`, `GET /metrics`, `GET /uptime`.

Protected: `GET /qr`, `GET /qr-image`, `POST /connect`, `POST /pair`, `POST /disconnect`, `POST /reconnect`, `POST /reset`, `GET /connection-info`, `POST /send-message`, `POST /send-media`, `POST /send-image`, `POST /send-document`, `POST /send-video`, `POST /send-audio`, `POST /send-location`, `GET /contacts`, `POST /contacts/import`, `GET /contacts/export`, `GET /groups`, `GET /groups/:id`, `GET /groups/:id/participants`, `GET /messages`, `GET /messages/:id`, `GET /chats`, `GET /chats/:id`, `GET /session`, `GET /logs`, `GET /statistics`, `POST /session/backup`, `POST /session/restore`, `POST /campaigns/send`.

API requests use the dashboard's HttpOnly session cookie. Public diagnostics expose status only. A send response means accepted by the WhatsApp socket, not guaranteed delivery/read receipt.

## .env configuration
| Key | Default | Purpose |
|---|---:|---|
| `PORT` | `3000` | Local server port; Railway sets its own PORT automatically |
| `DASHBOARD_PIN` | `784180` | Shared PIN; public in this repository |
| `DEFAULT_COUNTRY` | `IN` | Country for 10-digit numbers |
| `AUTH_DIR` | `/data/auth` | WhatsApp auth state |
| `DATA_DIR` | `/data/data` | App data and signing key |
| `SEND_DELAY_MS` | `3000` | Minimum delay between messages |
| `MAX_MEDIA_MB` | `50` | Maximum media size |
| `LOG_LEVEL` | `info` | Server log level |

Do not commit private API tokens, WhatsApp auth files or backups. Local session data and `node_modules` are ignored.

## Local validation
```bash
npm install
npm run check
npm start
```

Baileys uses the unofficial WhatsApp Web protocol, not Meta's official WhatsApp Business Platform. Follow WhatsApp rules and message only recipients who opted in. Use one Railway replica for one session. Attach a persistent volume at `/data`; without it, session files may be lost when the container is replaced.
