# iff-audio-server

Monorepo for a simple internal audio file server. Built for band members to listen, tag, comment on, and group audio files for release planning and sharing release candidates.

MP3s live in a flat folder configured by `LIBRARY_PATH`. A sync CLI upserts track rows by filename; the DB never deletes missing files (marks them absent). Auth is cookie sessions; there is no public signup — users are created with a CLI script.

## Prerequisites

- Node.js 20+ and npm
- Docker (for local Postgres)
- `ffmpeg` on `PATH` (used by `sync-library` to compute waveform peaks and durations, and by the API to remux tracks for playback; e.g. `brew install ffmpeg`)

## Setup

1. Install dependencies from the repo root:

   ```bash
   npm install
   ```

2. Copy the env example and fill in values:

   ```bash
   cp .env.example .env
   ```

   | Variable         | Scope           | Purpose                                                                               |
   | ---------------- | --------------- | ------------------------------------------------------------------------------------- |
   | `VITE_BASE_PATH` | Web (build/dev) | Asset base path. Local: `/`. Behind a subpath (e.g. k3s `/apppath`): `/apppath/`      |
   | `VITE_API_URL`   | Web (build/dev) | API URL used by the browser. Local: `/api` (Vite proxy). Prod example: `/apppath/api` |
   | `DATABASE_URL`   | API             | Postgres connection string                                                            |
   | `SESSION_SECRET` | API             | Long random string used to sign session cookies                                       |
   | `LIBRARY_PATH`   | API / CLIs      | Absolute or relative path to the flat MP3 library folder                              |
   | `CORS_ORIGIN`    | API             | If set, enables CORS for that origin (local Vite). Leave unset for same-origin prod   |
   | `COOKIE_SECURE`  | API             | `true` behind HTTPS so session cookies are marked Secure                              |
   | `TRUST_PROXY`    | API             | Optional. Defaults on when `COOKIE_SECURE=true` (TLS terminated at Apache/Ingress)    |
   | `COOKIE_PATH`    | API             | Optional. Public API path for the session cookie (default `/`). k3s sets `<base>/api` |
   | `PLAYBACK_CACHE_PATH` | API        | Optional. Where MP4 remuxes for playback are cached (default: system temp dir)        |

   Local defaults:

   ```env
   VITE_BASE_PATH=/
   VITE_API_URL=/api
   DATABASE_URL=postgresql://iff:iff@localhost:5432/iff
   SESSION_SECRET=change-me-to-a-long-random-string
   LIBRARY_PATH=./data/library
   CORS_ORIGIN=http://localhost:5173
   COOKIE_SECURE=false
   ```

3. Start Postgres:

   ```bash
   docker compose -f deploy/docker-compose.yml up -d
   ```

   This starts Postgres 16 on `localhost:5432` with user/password/db `iff` / `iff` / `iff`. Data is persisted in `data/postgres/`.

4. Apply database migrations:

   ```bash
   npm run migrate -w @iff/db
   ```

5. Create the library folder and drop MP3s in (flat — no subdirectories):

   ```bash
   mkdir -p data/library
   # cp /path/to/*.mp3 data/library/
   ```

6. Sync the folder into the database:

   ```bash
   npm run sync-library -w api
   ```

## Run locally

From the repo root (starts API and web in parallel):

```bash
npm run dev
```

Or separately:

```bash
npm run dev -w api
npm run dev -w web
```

- **API** — http://localhost:3000 (`PORT` overrides the default)
- **Web** — http://localhost:5173 (Vite proxies `/api` → `http://localhost:3000`)

Open the web UI at http://localhost:5173 and sign in with a user you created (below).

Health check (API directly):

```bash
curl http://localhost:3000/health
```

## End-to-end tests

Playwright tests in `apps/web/e2e/` drive the real app in headless Chromium. They need the same Postgres and ffmpeg as dev, and Chromium once (`npx playwright install chromium`).

```bash
npm run e2e
```

Each run recreates a separate database, `iff_e2e` on the server from `DATABASE_URL` (or set `E2E_DATABASE_URL`), generates a few MP3s in `tmp/e2e/library`, and starts its own API (port 3100) and web (port 5174). Dev data and dev servers are not touched.

## Admin tools

There is no registration or browser upload. Use these CLIs (require `DATABASE_URL`; sync/rename also require `LIBRARY_PATH`):

```bash
# Create a user (prompts for the password, or reads the first line of stdin)
npm run create-user -w api -- you@example.com

# Reset an existing user's password (errors if the user does not exist)
npm run create-user -w api -- you@example.com --reset

# Upsert tracks from the library folder (never deletes DB rows)
npm run sync-library -w api

# After renaming a file on disk, point the DB row at the new basename
# (keeps comments/arrangements attached via tracks.id)
npm run rename-track -w api -- old-name.mp3 new-name.mp3

# Apply migrations
npm run migrate -w @iff/db
```

- Email is stored lowercased; password must be at least 8 characters
- Sync only considers `*.mp3` files in the top level of `LIBRARY_PATH`
- Sync decodes new, changed, or not-yet-processed files with `ffmpeg` and stores `duration_seconds` plus an 800-bin overview waveform (`peaks`); a file that fails is logged and retried on the next sync. Without `ffmpeg` the step is skipped with a warning
- Players stream an MP4 remux of each MP3 (`/tracks/:id/stream`), made with `ffmpeg` on first play and cached in `PLAYBACK_CACHE_PATH`. The audio is copied, not re-encoded; the MP4 frame index makes seeking exact, where browsers seek VBR MP3s only approximately and the sound drifts seconds away from the playhead. If the remux fails the MP3 is served; browsers that can't play MP3 in MP4 (Safari) are given the MP3 directly. Downloads and arrangement "precise" mode use the original MP3
- Filenames are case-sensitive (as on Linux/k3s)

## Database

Schema lives in `packages/db`. Comments are one row per `(user, track)` (upsert); `#words` in a comment are personal keywords (highlighted, searchable, one click to share as a tag). Shared tags are band-wide: `tags` (unique name, optional category) and `track_tags` (who added it, when); anyone can add, remove, rename, merge or delete them. Arrangements are per-user documents with a JSON `clips` array (timeline position, source in-point, duration, lane). `events` feeds the "what's new" ribbon (comments, tags, release labels, new tracks from sync); the routes and the sync script write it, superseded entries are deleted and anything older than 90 days is pruned.

```bash
npm run migrate -w @iff/db
npm run generate -w @iff/db
npm exec -w @iff/db -- drizzle-kit studio
```

## Deploy

k3s under a public subpath (images, Ingress, Apache, migrate, sync, first user): see [deploy-k3s.md](./deploy-k3s.md).

Database backups (create on the server, download, restore, mirror the server DB into your local install): `deploy/k3s/db.sh`, see [deploy-k3s.md § Database backups](./deploy-k3s.md#10-database-backups).

## Project layout

```
apps/api          Fastify API (auth, library stream, comments/arrangements)
apps/web          React + Vite frontend
packages/db       Drizzle schema, migrations, DB client
deploy/           Docker Compose + k3s manifests
data/             Local Postgres volume + library folder (gitignored)
```
