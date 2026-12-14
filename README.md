# RB WhatsApp Manager — 90X Ultimate Edition

RB Developments · Node.js 22 · Express · Baileys · SQLite · Railway

One repository, one Railway service, one generated public URL. Express serves the existing dashboard and API from one origin. No PHP, separate frontend, external database, AI key or second service is required.

## Local setup
```bash
npm install
npm start
```
Open http://localhost:3000. Local development PIN: `784180`. In production, if `DASHBOARD_PIN` is not supplied, the app generates a private random PIN on first startup, stores it in `/data/data/.dashboard-pin`, and prints it once in deployment logs. Save it privately. You can set `DASHBOARD_PIN` through a private environment setting if you prefer.

## Railway
Deploy from GitHub with the Dockerfile. Generate a Railway domain and attach a persistent Volume mounted at `/data`. Baileys authentication is stored under `/data/auth`; SQLite and app data under `/data/data`. Use one replica for one WhatsApp session. Railway supplies `PORT` automatically.

## Security notice
The existing public repository had a tracked `.env` file. It is removed from this upgrade branch and ignored going forward, but removal does not erase Git history. Treat all values in that historical file as exposed and rotate them. Local development uses the known PIN `784180`. Production generates a random first-run PIN and persists it on the Railway volume; the source does not contain a production bootstrap PIN.

## API
See [docs/API.md](docs/API.md). Legacy endpoints remain available; matching routes are also exposed under `/api/*`. Public endpoints are diagnostic only. Sending, pairing, disconnect and reset require dashboard authentication.

Baileys is an unofficial WhatsApp Web protocol integration, not Meta's official Business Platform. No account-ban or message-delivery guarantee is possible.
