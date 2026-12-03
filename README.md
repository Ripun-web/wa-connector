# RB WhatsApp Connector

Node.js + Baileys WhatsApp connector with a built-in responsive web dashboard.

## Dashboard

After deploying the service, open the Render service URL in your browser. The dashboard is served from `/` and lets you:

- Monitor WhatsApp connection and server uptime
- Start/reconnect and disconnect the WhatsApp session
- Scan a QR code to link a device
- Send one-to-one text messages
- Send and verify OTP codes
- View/export local browser activity logs
- Change the connector URL and API key in dashboard settings

The frontend is a single `index.html` file. The dashboard stores its editable URL/key in the current browser's local storage.

## API key security

API-key authentication is optional but strongly recommended.

1. Open your Render service → **Environment**.
2. Add `CONNECTOR_API_KEY` with a long, random secret value.
3. Save and redeploy/restart the service.
4. Open the dashboard → **Settings** and enter the same value.
5. Save credentials and click **Test connection**.

The dashboard sends the key in the `X-API-Key` header (Bearer authorization is also accepted). When `CONNECTOR_API_KEY` is configured, all routes except `/`, `/health`, and `/api` require the correct key. If the environment variable is empty, API-key authentication is disabled.

**Never commit a real API key to GitHub.** If a key was shared publicly or pasted into a chat, rotate it in Render and update the dashboard settings.

## Endpoints

- `GET /` — Web dashboard
- `GET /api` — API information
- `GET /health` — Public health check
- `GET /status` — WhatsApp connection status
- `GET /qr` — QR text
- `GET /qr.png` — QR image
- `POST /connect` — Start connection
- `POST /send-message` — Send text message
- `POST /send-otp` or `POST /otp/request` — Send OTP
- `POST /verify-otp` or `POST /otp/verify` — Verify OTP
- `POST /disconnect` — Disconnect WhatsApp session

## OTP API examples

Send OTP:

```http
POST /send-otp
Content-Type: application/json
X-API-Key: YOUR_CONNECTOR_API_KEY

{"phone":"9876543210"}
```

Verify OTP:

```http
POST /verify-otp
Content-Type: application/json
X-API-Key: YOUR_CONNECTOR_API_KEY

{"phone":"9876543210","otp":"123456"}
```

OTP defaults: 6 digits, 5-minute expiry, 60-second resend cooldown, 5 requests per number per hour, and 5 failed verification attempts per OTP. OTP hashes and rate-limit history are currently held in memory and are lost on process restart.

## Run locally

Requirements: Node.js 20+ and npm.

```bash
git clone https://github.com/Ripun-web/wa-connector.git
cd wa-connector
npm install
npm start
```

Set environment variables in your hosting provider as needed:

- `PORT` — supplied automatically by Render/Railway
- `AUTH_DIR` — WhatsApp session directory
- `DATA_DIR` — QR image storage directory
- `CONNECTOR_API_KEY` — optional API key protection
- `DEFAULT_COUNTRY` — defaults to `IN`
- `OTP_TTL_MS`, `OTP_COOLDOWN_MS`, `OTP_MAX_PER_HOUR`, `OTP_MAX_VERIFY_ATTEMPTS`
- `SEND_DELAY_MS`, `LOG_LEVEL`

For reliable WhatsApp sessions on Render, use persistent storage for the auth directory. Without persistent storage, the session may be lost on redeploy/restart.

## Important usage note

Use only for legitimate, consented messaging. Avoid spam and unwanted automation and follow WhatsApp terms and applicable laws. No technical solution can guarantee that an account will never be restricted or banned.
