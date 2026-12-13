# WX-APX — WhatsApp API

Open-source Node.js WhatsApp Web connector using [Baileys](https://github.com/WhiskeySockets/Baileys). One flat repository: the server, dashboard, and configuration files live in the repository root.

## Features

- Link a WhatsApp account using QR code **or** phone-number pairing code.
- Send text, images, videos, audio, documents, and captions.
- Send consent-based CSV batches with a message and optional shared media.
- Health/status endpoints, QR image endpoint, reconnect, disconnect, and reset controls.
- Password-protected dashboard and optional API-key authentication.
- Railway deployment with a persistent volume; Ubuntu local deployment.
- No WhatsApp API key required. You must link your own WhatsApp account.

## Files

- `connector.js` — Node.js API server and Baileys connection.
- `index.html` — built-in dashboard (root-level, no public/ folder).
- `package.json` — dependencies and start scripts.
- `.env.example` — environment variable template.
- `railway.json` — Railway build, start, health-check and restart settings.

## Ubuntu setup

Requirements: Ubuntu 22.04+ and Node.js 20 or newer.

```bash
sudo apt update
sudo apt install -y curl ca-certificates
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs git
git clone https://github.com/Ripun-web/wa-connector.git
cd wa-connector
npm install
cp .env.example .env
```

Edit `.env` and set a strong `ADMIN_PASSWORD`, a long random `SESSION_SECRET`, and an optional `CONNECTOR_API_KEY`. Then run:

```bash
npm start
```

Open `http://localhost:3000`. For a persistent Ubuntu service, run it under a process manager such as systemd or PM2 and keep the `auth/` directory private.

## Railway deployment

1. Create a Railway project and deploy from the GitHub repository `Ripun-web/wa-connector`.
2. Add a Railway Volume and mount it at `/data`.
3. Add these service variables:
   - `ADMIN_PASSWORD` — strong dashboard password.
   - `SESSION_SECRET` — long random secret; keep it stable across deploys.
   - `CONNECTOR_API_KEY` — optional but recommended for API clients.
   - `AUTH_DIR=/data/auth`
   - `DATA_DIR=/data/data`
   - `DEFAULT_COUNTRY=IN`
   - `SEND_DELAY_MS=3000`
4. Deploy. Railway supplies `PORT`; the server binds to `0.0.0.0` and exposes `/health`.
5. Open the Railway public domain, log in, then choose QR or pairing-code connection.

**Persistent storage is essential.** Without the volume, WhatsApp credentials may be lost on a redeploy or restart. Keep one active Railway replica for a single linked WhatsApp session; do not run multiple replicas against the same auth state.

## API authentication

Set `CONNECTOR_API_KEY` in the hosting environment. Send it as `X-API-Key` or `Authorization: Bearer YOUR_KEY`. Dashboard browser actions use the password login cookie. Never commit real secrets or session files.

## API endpoints

| Method | Endpoint | Purpose |
|---|---|---|
| GET | `/health` | Public health check |
| GET | `/status` | WhatsApp connection status |
| GET | `/qr` | Current QR text |
| GET | `/qr.png` | QR image |
| POST | `/connect` | Start/reconnect |
| POST | `/pair-phone` | Generate pairing code |
| POST | `/send-message` | Send text |
| POST | `/send-media` | Send media with optional caption |
| POST | `/send-csv` | Consent-gated CSV + message + optional media |
| POST | `/disconnect` | Log out current device |
| POST | `/reset/whatsapp` | Erase linked session and prepare fresh QR |
| POST | `/reset/messages` | Clear local message history |
| POST | `/reset/otp` | Clear OTP state |
| POST | `/reset/all` | Factory reset (requires dashboard password and typed confirmation) |

All private endpoints require a dashboard session or API key. `/health` is public for Railway health checks.

### Connect using QR

```bash
curl -X POST https://YOUR-DOMAIN/connect -H "X-API-Key: YOUR_KEY" -H "Content-Type: application/json" -d '{}'
curl https://YOUR-DOMAIN/qr.png -H "X-API-Key: YOUR_KEY" --output qr.png
```

Scan from WhatsApp → Linked Devices → Link a Device.

### Connect using pairing code

```bash
curl -X POST https://YOUR-DOMAIN/pair-phone \
  -H "X-API-Key: YOUR_KEY" -H "Content-Type: application/json" \
  -d '{"phone":"919876543210"}'
```

Use digits only, including country code. Enter the returned code in WhatsApp → Linked Devices → Link with phone number.

### Send text

```bash
curl -X POST https://YOUR-DOMAIN/send-message \
  -H "X-API-Key: YOUR_KEY" -H "Content-Type: application/json" \
  -d '{"to":"919876543210","text":"Hello from WX-APX"}'
```

### Send media with message/caption

```bash
curl -X POST https://YOUR-DOMAIN/send-media \
  -H "X-API-Key: YOUR_KEY" -H "Content-Type: application/json" \
  -d '{"to":"919876543210","url":"https://example.com/photo.jpg","caption":"Hello!","fileName":"photo.jpg"}'
```

The media endpoint also accepts base64 JSON or a raw binary request body. See the server's media size limit configuration.

### CSV + message + media

CSV must contain a phone column and a consent column. Only rows with `yes`, `true`, `1`, or `y` in consent are sent. The optional `message` column overrides the shared message for that recipient. Maximum 50 recipients per request.

Example `contacts.csv`:

```csv
phone,message,consent
919876543210,Hello Ripun,yes
919812345678,Hi there,true
919800000000,Do not message,no
```

Send it as JSON (CSV text in the `csv` property):

```bash
curl -X POST https://YOUR-DOMAIN/send-csv \
  -H "X-API-Key: YOUR_KEY" -H "Content-Type: application/json" \
  --data-binary @payload.json
```

Example `payload.json`:

```json
{
  "csv": "phone,message,consent\\n919876543210,Hello there,yes\\n919812345678,Welcome,true",
  "media": {
    "url": "https://example.com/announcement.jpg",
    "fileName": "announcement.jpg",
    "mimetype": "image/jpeg"
  }
}
```

If media is provided, each eligible recipient receives the media with their row message as the caption. Without media, each receives a text message. Sending is sequential and respects `SEND_DELAY_MS`. Do not use this for unsolicited bulk messaging; message only people who explicitly opted in.

## Environment variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | Railway supplies this automatically |
| `HOST` | `0.0.0.0` | Bind host |
| `ADMIN_PASSWORD` | unset | Required for dashboard login |
| `SESSION_SECRET` | generated per process | Set a stable random secret |
| `CONNECTOR_API_KEY` | unset | API key for non-browser clients |
| `AUTH_DIR` | `./auth` | Baileys auth state directory |
| `DATA_DIR` | `./data` | Local message/security data |
| `DEFAULT_COUNTRY` | `IN` | Adds +91 to 10-digit numbers |
| `SEND_DELAY_MS` | `3000` | Minimum delay between sends |
| `MAX_MEDIA_MB` | `50` | Maximum media file size |
| `LOG_LEVEL` | `info` | Pino log level |

## Security and limitations

- This uses the unofficial WhatsApp Web protocol via Baileys, not Meta's official WhatsApp Business Platform.
- Link only accounts you own or are authorized to operate.
- Send messages only to recipients who have explicitly agreed to receive them.
- Bulk/automated messaging may violate WhatsApp policies and can result in account restrictions.
- Railway needs a persistent volume for session storage. Do not expose `auth/`, `data/`, `.env`, or your API key.
