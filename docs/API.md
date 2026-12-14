# RB WhatsApp Manager 90X API

All requests use the same Railway origin. Use relative paths such as `fetch('/api/status')`.

## Authentication
Sign in using `POST /auth/login` with JSON `{"pin":"..." }`. Protected API routes require the resulting HttpOnly SameSite session cookie. State-changing requests reject cross-origin Origin headers. Never commit `.env`, auth state, database files or session backups.

## Public diagnostics
- GET /api
- GET /api/health
- GET /api/status
- GET /api/version
- GET /api/uptime

## Protected connection
- GET /api/connection
- GET /api/qr
- GET /api/qr.png (JSON data URL via existing QR image handler)
- POST /api/connect
- POST /api/pairing-code
- POST /api/disconnect
- POST /api/logout
- POST /api/reconnect
- POST /api/reset

## Protected messaging
- POST /api/send-message
- POST /api/send-media
- POST /api/send-image
- POST /api/send-video
- POST /api/send-audio
- POST /api/send-document
- POST /api/send-location

## Protected data
- GET /api/contacts; POST /api/contacts/import; GET /api/contacts/export
- GET /api/chats; GET /api/chats/:id
- GET /api/groups; GET /api/groups/:id; GET /api/groups/:id/participants
- GET /api/messages; GET /api/messages/:id
- GET /api/statistics; GET /api/logs; GET /api/system; GET /api/session

## Example
```js
const r=await fetch('/api/send-message',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify({to:'919876543210',message:'Hello'})});
const data=await r.json();
if(!r.ok||!data.success) throw new Error(data.error||'Request failed');
```

A successful send means accepted by the WhatsApp socket, not confirmed delivered/read. Baileys is an unofficial WhatsApp Web integration. Send only to opted-in recipients.
