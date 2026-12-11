# Murshid Remote

Backend for remotely operating the owner's phone (vivo Y29 5G) with full consent.
Hard limits: no silent install, no signature spoofing, no Play Integrity bypass.

## Backend

Node.js, zero dependencies. Deploy on Render (free plan).

```bash
cd backend
REMOTE_TOKEN=<secret> PORT=3000 node server.js
```

- `GET /health` → `{"ok":true}` (no auth)
- All `/api/*` require header `X-Murshid-Token: <REMOTE_TOKEN>`, else 401.
- `POST /api/commands` — queue a command (`STATUS`, `DOWNLOAD_APK`, `INSTALL_APK`, `LAUNCH_APP`, `SCREENSHOT`)
- `GET /api/commands/next?device_id=<id>` — agent poll
- `POST /api/commands/:id/result` — agent reports completion
- `GET /api/commands` — operator view
- `POST /api/screenshots` / `GET /api/screenshots/latest?device_id=<id>` — last 5 screenshots per device, in memory

See `docs/DESIGN.md` for the full design.
