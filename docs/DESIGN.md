# Murshid Remote — Design v1

Owner's phone only (vivo Y29 5G, Android 16, arm64), with the user's full
consent. Hard limits: NO silent install (Android forbids it — install always
shows the system installer and the user taps Install), NO signature spoofing,
NO Play Integrity bypass, NO credential theft, NO control of any other phone.

## Architecture

```
Operator CLI (this VM)  ──HTTPS──>  Backend (Render free, Node)
                                          │  in-memory queue + results
Phone agent APK (Kotlin) ──HTTPS──>  Backend (polls every 5s)
```

Backend choice: Render Node service, in-memory store (no DB in v1).
Free tier sleeps when idle; the agent's 5s polling keeps it awake while the
agent runs. Queue loss on restart is acceptable in v1 — the operator simply
re-queues. Auth: one shared secret token, header `X-Murshid-Token`.
The token is generated at deploy time, stored as a Render env var
(`REMOTE_TOKEN`), and NEVER written into chat, memory, or git.

## Backend API (all JSON, all require the token header except /health)

- `GET /health` → `{"ok":true}` (no auth)
- `POST /api/commands` body `{"type":"STATUS"|"DOWNLOAD_APK"|"INSTALL_APK"|"LAUNCH_APP"|"SCREENSHOT","args":{...}}`
  → `{"id":"cmd_...","type":...,"status":"queued"}`
- `GET /api/commands/next?device_id=<id>` (agent poll)
  → `{"command":null}` when empty, else `{"command":{"id","type","args","created_at"}}`
- `POST /api/commands/:id/result` body `{"status":"ok"|"error","detail":"...","data":{...}}`
  → `{"ok":true}` (agent reports completion; command moves to done)
- `GET /api/commands` → list of recent commands with status/result (operator view)
- `POST /api/screenshots` body `{"device_id":"...","png_base64":"...","width":..,"height":..}` (agent uploads; backend keeps last 5 per device, in memory)
  → `{"ok":true,"id":"shot_..."}`
- `GET /api/screenshots/latest?device_id=<id>` → `{"shot":null|{id,device_id,created_at,png_base64,width,height}}`

## Command payloads

- `STATUS` args `{}` → result data: `{"packages":[...installed package names...], "model":"vivo Y29 5G", "android":"16", "agent_version":"1"}`
- `DOWNLOAD_APK` args `{"url":"https://...apk","name":"test.apk"}` → downloads to
  `getExternalFilesDir()/downloads/<name>`; result data `{"path":"...","bytes":N}`
- `INSTALL_APK` args `{"path":"..."}`
  (path must be one the agent downloaded, or an absolute path under the agent's
  external files dir) → starts the system PackageInstaller intent via
  FileProvider; result `{"status":"ok","detail":"installer launched — user must tap Install"}`
  (the agent cannot know the user's tap outcome; a later STATUS call listing
  the package proves success)
- `LAUNCH_APP` args `{"package":"com.example.app"}` → launch intent; result ok/error
- `SCREENSHOT` args `{}` → MediaProjection capture (user grants consent once per
  session from the agent app's "Start screen sharing" button); result data
  `{"shot_id":"..."}` and the PNG is POSTed to /api/screenshots

## Agent APK (Kotlin, manual build — Gradle does NOT work on this VM)

- Package: `com.murshid.remote`
- App name: Murshid Remote
- minSdk 29, targetSdk 34, arm64 only (phone is arm64; keep it simple)
- Foreground service `RemoteService` with a persistent notification ("Murshid Remote is running").
  Polls `GET /api/commands/next` every 5 seconds with OkHttp (okhttp 4.12.0 +
  okio already cached in ~/workspace/jarvis-full-build/libs/).
- MainActivity: simple UI with three fields — Backend URL, Token, Device ID —
  saved to SharedPreferences, a Start/Stop service button, and a
  "Start screen sharing" button (MediaProjection permission intent).
- Permissions: INTERNET, FOREGROUND_SERVICE, FOREGROUND_SERVICE_DATA_SYNC,
  REQUEST_INSTALL_PACKAGES, READ/WRITE_EXTERNAL_STORAGE (legacy, for the
  download dir), POST_NOTIFICATIONS. FileProvider authority
  `com.murshid.remote.fileprovider`.
- Signing: debug keystore (same pattern as jarvis builds:
  ~/workspace/jarvis-lite/debug.keystore, pass android). Keep the APK
  debuggable=false, versionCode 1, versionName 1.0.
- Build route: aapt2 compile/link + kotlinc + d8 (build-tools 35.0.0) +
  zipalign + apksigner. Reference: ~/workspace/jarvis-full-build/build-1.9.11.sh
  (JDK ~/workspace/.jdk17, SDK ~/workspace/.android-sdk, kotlin
  ~/workspace/.kotlin). NO AppCompat/Material — plain android.* APIs only,
  so the build needs only kotlin-stdlib + okhttp + okio + android.jar.
  This keeps the build small and reproducible.

## Operator CLI

`~/workspace/murshid-remote/operator/remote.py` — Python, stdlib only
(urllib), reads backend URL + token from `~/workspace/murshid-remote/operator/config.json`
(which is NOT committed to git):

- `remote.py status` — queue STATUS, wait, print result
- `remote.py download <url> [name]` — queue DOWNLOAD_APK, wait for result
- `remote.py install <path-on-phone>` — queue INSTALL_APK
- `remote.py launch <package>` — queue LAUNCH_APP
- `remote.py shot` — queue SCREENSHOT, fetch latest screenshot, save as PNG
- `remote.py commands` — list recent commands
- Every command waits up to 120s polling the backend for the result and
  prints it.

## Stages and verification

1. Backend live on Render, /health returns ok, auth enforced on /api/*.
2. Agent APK builds, signs, verifies (apksigner), installs in the emulator
   (if the emulator works) or on the phone; STATUS round-trips.
3. DOWNLOAD + INSTALL + LAUNCH of a small test APK end-to-end.
4. SCREENSHOT round-trip (PNG visible via operator CLI).
5. Setup guide in simple Bengali.

Stages 3–5 need the user's phone (install the agent APK, grant permissions,
tap Install when the system installer appears). Nothing is "done" until a
real round-trip passes on the real phone.
