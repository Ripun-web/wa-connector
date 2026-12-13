# RB WhatsApp Manager Ultimate 2.0

By RB Developments. Railway Node.js + Express + Baileys backend, with a single-file PHP 8.1+ cPanel dashboard.

## Repository files
- `server.js` — Railway REST API and Baileys connection.
- `index.php` — cPanel dashboard and server-side API proxy.
- `package.json`, `railway.json`, `.env.example`, `LICENSE`.

## Railway deployment
1. Deploy this repository as a Railway Node.js service.
2. Add a Railway Volume mounted at `/data`.
3. Set variables:
   - `RB_API_SECRET`: long random secret (same value as cPanel's `RB_BACKEND_SECRET`).
   - `AUTH_DIR=/data/auth`
   - `DATA_DIR=/data/data`
   - `DEFAULT_COUNTRY=IN`
   - `SEND_DELAY_MS=3000`
   - `MAX_MEDIA_MB=50`
4. Generate a Railway public domain. Railway supplies `PORT`; the service binds to `0.0.0.0`.
5. Keep one running replica for one WhatsApp account. Never delete the volume if you want to preserve the linked session.

## cPanel deployment
1. Upload only `index.php` to your cPanel document root.
2. Configure PHP 8.1+ and enable cURL.
3. Set server-side PHP environment values (cPanel PHP-FPM environment settings or hosting-provider environment configuration):
   - `RB_BACKEND_URL=https://YOUR-RAILWAY-DOMAIN`
   - `RB_BACKEND_SECRET=the-same-value-as-RB_API_SECRET`
   - `RB_DASHBOARD_ALLOWED_IPS=your.public.ip.address` (comma-separated). This protects sensitive dashboard actions without a dashboard login screen.
4. Do not place the secret in HTML, JavaScript, query strings, or public files.

## Security model
Read-only health/status/version/metrics are public. All QR/session/contact/group/history and messaging operations require the backend secret. The PHP file holds that secret server-side and proxies AJAX calls. Sensitive proxy actions additionally require the visitor IP to match `RB_DASHBOARD_ALLOWED_IPS`. With no IP allowlist, the dashboard remains read-only. For teams or changing IPs, protect the cPanel site with a deployment-level identity gateway such as Cloudflare Access; this project intentionally has no dashboard PIN/login screen. Do not expose a public unrestricted messaging relay.

## API endpoints
Public: `GET /health`, `GET /status`, `GET /version`, `GET /info`, `GET /metrics`, `GET /uptime`.

Authenticated: `GET /qr`, `GET /qr-image`, `POST /connect`, `POST /pair`, `POST /disconnect`, `POST /reconnect`, `POST /reset`, `GET /connection-info`, `POST /send-message`, `POST /send-media`, `POST /send-image`, `POST /send-document`, `POST /send-video`, `POST /send-audio`, `POST /send-location`, `GET /contacts`, `POST /contacts/import`, `GET /contacts/export`, `GET /groups`, `GET /groups/:id`, `GET /groups/:id/participants`, `GET /messages`, `GET /messages/:id`, `GET /chats`, `GET /chats/:id`, `GET /session`, `GET /logs`, `GET /statistics`, `POST /session/backup`, `POST /session/restore`, `POST /campaigns/send` (up to 50 consented recipients per request).

Use `X-API-Key: YOUR_RB_API_SECRET` for direct API requests. Never expose this key in browser code.

### Consent-based CSV campaign

CSV rows must include `phone` and `consent` (`yes`, `true`, `1`, or `y`). An optional `message` column overrides the shared message. The dashboard includes a CSV Campaigns page. The endpoint skips rows without explicit consent and reports accepted/skipped/failed results. WhatsApp socket acceptance is not proof of delivery.

## Examples
```bash
curl https://YOUR-RAILWAY-DOMAIN/health
curl -H "X-API-Key: $RB_API_SECRET" -X POST https://YOUR-RAILWAY-DOMAIN/connect
curl -H "X-API-Key: $RB_API_SECRET" https://YOUR-RAILWAY-DOMAIN/qr-image
curl -H "X-API-Key: $RB_API_SECRET" -H "Content-Type: application/json" \
  -d '{"to":"919876543210","message":"Hello"}' \
  https://YOUR-RAILWAY-DOMAIN/send-message
```

## Notes
Baileys uses the unofficial WhatsApp Web protocol; this is not Meta's official WhatsApp Business Platform. Message only people who have explicitly opted in. WhatsApp may restrict accounts for policy violations. Send status means accepted by the local WhatsApp socket, not guaranteed delivered/read. Session backup contains credentials and must be stored encrypted and privately.
