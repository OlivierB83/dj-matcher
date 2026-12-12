# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

DJ Matcher — a tool that suggests harmonically and rhythmically compatible tracks for a DJ set. The user searches the local catalog (plus Deezer as an external complement), picks a "current" track, and the app ranks suggestions from a locally-enriched catalog of tracks with BPM/key/danceability/genre metadata.

**No Spotify at runtime** (decided 2026-09-20, before the public iOS release): the web and iOS apps only talk to the backend, and the backend routes they use (`/api/suggestions`, `/api/local-search`, `/api/search`, `/api/add-track`, `/api/enrich`) never call Spotify. Spotify only survives in the offline playlist-import pipeline (`/login`, `/callback`, `/api/import-playlist`) and as an optional search link in the iOS preview picker. Spotify stopped exposing `popularity` / `preview_url` to this app in 2026, so don't reintroduce it.

**No Spotify data stored either** (cleanup of 2026-12-11, ahead of the Spotify Developer Terms effective 2027-01-07 — see "Spotify rules" below): the catalog and every tracked file are free of Spotify IDs and Spotify CDN covers. The pivot identifier is the **ISRC** (from Deezer); every enrichment source is queried by ISRC or by artist + title.

**Direct Spotify link, resolved on the fly** (asked by the user on 2026-12-11, who prefers opening the exact track over a Spotify search): `spotify-links.js` looks up the Spotify track id by ISRC on ReccoBeats when the backend answers `/api/suggestions`, `/api/add-track` and `/api/track-correct`, and puts `spotifyId` on the *response copies* only (current track + suggestions). The iOS app already opens `open.spotify.com/track/{id}` when the field is present and falls back to a Spotify search otherwise. No Spotify API call, nothing written to the catalog or to disk: a 1 h in-memory cache only. Best-effort: 5 ISRCs per call in parallel, at most 1.2 s added to a response (late answers still fill the cache), 2 min pause after 3 failed calls. ReccoBeats returns many Spotify versions per ISRC; the one available in France with the highest popularity is kept. Never attach these ids to catalog entries (they would be committed to GitHub). `SPOTIFY_LINKS=off` on Render disables it; `/api/sources-status` shows its state under `spotifyLinks`.

Two halves:
- **App** — Vite + React 19 frontend (`src/App.jsx`) + Express backend (`server.js`). Runs interactively for DJs.
- **Catalog pipeline** — Node scripts that import Spotify playlists and enrich tracks with audio features from external APIs into `knownTracks.json`.

**Deployment**: same git repo (`github.com/OlivierB83/dj-matcher`) deploys to two places — frontend on Vercel (`dj-matcher.vercel.app`), backend on Render. Pushing to `main` redeploys both. Local dev mirrors this split (Vite on :5173, Express on :3001).

## Commands

```
npm run dev              # Vite frontend (default port 5173)
npm run build
npm run preview
npm run lint             # ESLint flat config (eslint.config.js)
node server.js           # Backend, port 3001 (override with PORT)

# Catalog pipeline (backend must be running for the importer step)
node catalog-pipeline.js          # full pipeline: import playlists then enrich
node playlist-batch-importer.js   # just the playlist import step
node catalog-builder.js           # just the enrichment step
node merge-manual-import.js       # merge manual-import.json into knownTracks.json
```

There is no test suite.

## Architecture

### Frontend (`src/App.jsx`)

Single-file React component. The matching logic lives entirely client-side:

- `keyMap` / `toCamelot()` — converts musical keys (e.g. `C`, `F#m`, `Bb`) to Camelot wheel notation (e.g. `8B`, `11A`).
- `scoreTrack(current, candidate)` — produces a 0–100 score: BPM proximity (≤40), key compatibility via Camelot (≤35), genre overlap (10), year proximity (8), danceability proximity (7). Output includes a French human-readable `reason` string.
- `runSearch()` calls **both** `/api/local-search` and `/api/search` (Deezer), deduplicates external results that overlap the local catalog (canonical key), and enriches the remaining items via `/api/enrich`. Local items are pre-enriched. If the backend answers `limited: true`, the status line says the external search is temporarily limited.
- `components/CamelotTile.jsx` — generated fallback cover (hue from the Camelot wheel position, key + BPM text) used wherever a track has no artwork. Same formula as `CamelotTile` in the iOS app.
- Frontend reads `VITE_API_URL` (defaults to `http://localhost:3001`).

### Backend (`server.js`)

Express server. The catalog lives **in memory** via `catalog-store.js`: loaded from GitHub `main` at startup through the GitHub API (blob fetched by sha — never stale; the raw URL, which is cached ~5 min, then the deploy's local copy are only fallbacks), never re-read per request; `/api/add-track` appends in memory, rewrites the local file and commits the batch to GitHub through the Contents API (debounced 60 s, commit message tagged `[skip render] [vercel skip]` so a new title doesn't trigger a redeploy). The store never overwrites a GitHub version it has not read (fix of 2026-12-12): `baseSha` is the blob sha the in-memory catalog derives from and every commit is sent with it, so a commit made in between (weekly cron, a local script, a migration) makes GitHub answer 409 and the store reloads the remote catalog and replays its pending operations on top. With an unknown base (API down at startup) it reloads before writing; an empty or amputated remote catalog (under 90 % of the in-memory size) is never accepted nor pushed over. This is the free-tier persistence chosen 2026-09-20: Render's disk is ephemeral, GitHub is the source of truth. Needs `GITHUB_TOKEN` on Render (without it: local-only, dev mode). `/api/catalog-status` shows source, `loadedVia` (`api` / `raw` / `local`), `baseSha`, pending count and last push result; `?push=1` forces a commit. Responses are gzip-compressed (`compression`). Routes:

- `GET /login` → `GET /callback` — Spotify OAuth (Authorization Code flow). Access + refresh tokens are persisted to `.spotify-token.json` (gitignored). On startup the server reloads them; expired access tokens are auto-refreshed via the refresh token. Spotify refresh tokens expire 6 months after the authorization, so `/login` has to be re-run twice a year (last done 2026-12-09) or when the token file is lost (e.g. cold start on an ephemeral host).
- `GET /api/search?q=` — external search via the **Deezer public API** (`deezer.js`: 6 h in-memory cache + global limiter of 40 req / 5 s, because Deezer's 50 req / 5 s quota is per IP and shared by every user behind Render). Returns `{ source: "deezer", results: [{ artist, title, album, year, image, deezerId, isrc, rank, previewUrl, deezerUrl }], limited?: true }`. Never errors on quota: `limited: true` and an empty list.
- `GET /api/local-search?q=` — substring search over `knownTracks.json`.
- `GET /api/enrich?artist=&title=` — pure lookup in `knownTracks.json` (matches via `normalize(artist) + normalize(title)`). Never writes. Returns `{found: false, message: "Titre absent du catalogue local"}` on miss.
- `GET /api/known-tracks` — dump of the local catalog.
- `POST /api/add-track` `{artist, title}` — iOS "Ajouter au catalogue": `djay-enrich.js#buildNewTrack` cascade **Deezer** (deezerId, ISRC, album, year, cover, popularity) → **getsongbpm** (BPM, key, genres, danceability) → **Songstats by ISRC** (paid) → **ReccoBeats** audio-features **by ISRC** (free last resort; `/v1/track?ids=` accepts an ISRC, roughly 3 catalog titles out of 4 are known there). Optional `bpm` / `key` in the body = manual entry by the DJ (source `manual`), used when no source knows a brand-new track; requires the `X-Editor-Code` header (same `EDITOR_CODE` gate as corrections). Persisted through `catalog-store.js` (see above). Concurrent requests for the same title (the iOS auto-add retries 3 times) share one cascade and never append twice. In practice every iOS add got its BPM/key from Songstats, so a rejected Songstats key breaks the whole feature: the 422 message then names the source that refused the key.
- `GET /api/sources-status` — read-only live check of everything add-track depends on: Deezer, getsongbpm, Songstats, ReccoBeats and the GitHub token (validity + expiration date). `ok: false` as soon as one link is down, with a `detail` per source. Run it first when "Ajouter au catalogue" fails. The Songstats probe is a paid call, so a good result is cached 6 h (a failure 5 min).
- `POST /api/track-correct` `{artist, title, bpm?, key?}` + header `X-Editor-Code` — deliberate correction by an authorised DJ (iOS "Corriger" form with recap + confirmation). Gated by the `EDITOR_CODE` env var on Render (503 if unset, 403 if wrong): a careless DJ would pollute the shared catalog. Changed fields become `bpmSource` / `keySource: "manual"` (never overwritten by the pipeline: `djay-ax-import.js` and `normalize-catalog-bpm.js` skip manual values), analyser values kept in `bpmMeasured` / `keyMeasured`, `correctedAt` stamped, persisted via `catalog-store.patch`, answers like `/api/suggestions` re-scored.
- `GET /api/import-playlist/:playlistId` — offline pipeline only: paginates the Spotify playlist API (the Personal tier only serves the logged-in user's own playlists) and **overwrites `catalog-input.json`** with `{title, artist, isrc}` per track — nothing else from Spotify is kept.

### Catalog pipeline

Data flows: `playlists.json` → (importer hits backend) → `catalog-input.json` → (builder) → `knownTracks.json` (+ `catalog-failures.json`).

- `playlist-batch-importer.js` calls the **running backend** at `http://127.0.0.1:3001/api/import-playlist/:id` for each playlist ID/URL in `playlists.json`, then dedupes and writes `catalog-input.json`. Note: each call to the backend overwrites `catalog-input.json`, and the importer reads it back after each call — so the importer's own merge step depends on this back-and-forth file I/O via the backend.
- `catalog-builder.js` adds the `catalog-input.json` entries that aren't already in `knownTracks.json`. Each title is first resolved on **Deezer** (by ISRC, then by search), then goes through the same cascade as `/api/add-track` (`djay-enrich.js#buildNewTrack` with `source: "playlist_import"`): **GetSongBPM first**, **Songstats by ISRC** only when BPM or key is still missing (metered/paid — see `logSongstatsRequest` and `songstats-usage-log.json`), ReccoBeats by ISRC last. The entry is written with Deezer's artist/title/album/year/cover. Throttled at 120ms/track, capped at 500 tracks/run; processed titles are removed from `catalog-input.json`. BPM is auto-normalized to the 70–180 range (halved if >180, doubled if <70).
- `djay-ax-import.js` (djay Pro library import, see `djay-import-all.sh`) enriches new tracks through `djay-enrich.js#enrichTrack`: Deezer (deezerId, ISRC, album, year, cover, popularity), ReccoBeats by ISRC (danceability), genres from the artist cache → getsongbpm → Songstats by ISRC.
- `catalog-pipeline.js` orchestrates the two above and pre-flights the backend with a fetch to `/api/known-tracks`.
- `refresh-popularity-deezer.js` — weekly popularity refresh from the Deezer public API (`rank` 0–1 000 000 → `popularity` 0–100, "Populaires" threshold raised to 85 in both apps because Deezer ranks skew high). Run by the GitHub Actions cron in `.github/workflows/refresh-popularity.yml` (Sundays 03:00 UTC; GitHub auto-disables it after 60 days without commits — re-enable from the Actions tab). Spotify stopped returning `popularity` and `preview_url` to this app in 2026, so don't try to refresh popularity from Spotify or ReccoBeats. `--cache-only` / `--apply-cache` split the network step from the catalog write when another script is writing `knownTracks.json`.
- `migrate-covers-itunes.js` — one-off, resumable migration of cover URLs from the Spotify CDN to the iTunes Search API (`image` on mzstatic.com, plus `appleUrl` and `imageSource: "itunes"`), so the apps don't touch Spotify at runtime. iTunes hard-blocks (HTTP 403) after ~600 requests per cycle unless throttled to ~2 s/request; the script persists every 25 entries and skips entries already migrated, so just relaunch it after a cooldown.
- `backfill-covers-deezer.js` — complement for entries iTunes could not find: takes the album cover from Deezer via the `deezerId` resolved by the popularity script (`imageSource: "deezer"`). The ~74 entries that still pointed at i.scdn.co were handled on 2026-12-11 (9 got a Deezer cover, 65 lost their cover), so ~93 entries have no cover and fall back to the Camelot tile. `imageSource` values: `itunes`, `deezer`, or absent (no cover).

### Data files (canonical)

- `knownTracks.json` — the catalog. Written by `catalog-builder.js`, `merge-manual-import.js`, the migration scripts, the weekly popularity workflow, and (on Render, via GitHub commits) the backend's `/api/add-track`. Always `git pull` before running a local script that writes it, so you don't overwrite app-side additions. Avoid running enrichment scripts in parallel.
- `catalog-input.json` — staging area between import and enrichment (`{title, artist, isrc}`). Overwritten freely, emptied by the builder, **gitignored** (it is a copy of a Spotify playlist).
- `playlists.json` — list of Spotify playlist IDs or URLs to import.
- `manual-import.json` — hand-curated tracks merged via `merge-manual-import.js`.
- `songstats-usage-log.json` — journal of paid Songstats calls (tracked).
- `catalog-failures.json` — titles the last builder run could not resolve (**gitignored**, same reason as `catalog-input.json`).

## Environment

`.env` (loaded via `dotenv` in `server.js` and `catalog-builder.js`):

- `SPOTIFY_CLIENT_ID`, `SPOTIFY_CLIENT_SECRET`, `SPOTIFY_REDIRECT_URI` — Spotify OAuth + client credentials. `SPOTIFY_REDIRECT_URI` differs by environment (local: `http://127.0.0.1:3001/callback`; Render: the public Render URL + `/callback`) and must be whitelisted in the Spotify app dashboard.
- `GETSONGBPM_API_KEY`, `SONGSTATS_API_KEY` — used by the enrichment pipeline (`catalog-builder.js`).
- `GITHUB_TOKEN` — fine-grained personal access token scoped to this repo with *Contents: read and write*; lets the Render backend commit app-side catalog additions to `main` (`catalog-store.js`). Optional `GITHUB_REPO` / `GITHUB_BRANCH` override the defaults.
- `EDITOR_CODE` — shared secret typed once in the iOS settings by trusted DJs; required by `/api/track-correct`. Unset = corrections disabled.
- `SPOTIFY_LINKS` — set to `off` to disable the on-the-fly direct Spotify link (`spotify-links.js`). Unset = enabled.
- `PORT` — backend port (default 3001).
- `VITE_API_URL` — frontend → backend base URL (default `http://localhost:3001`; the Vercel deploy points this at the Render backend).

Note: `.env` is gitignored and untracked since 2026-11-22 (it had been committed from the initial commit in a **public** repo, so every key present back then is in the history — those keys were rotated). Never commit secrets; production values live in the Render dashboard (Environment tab). `knownTracks.json` is still tracked in git.

## Spotify rules (Developer Terms and Policy effective 2027-01-07)

The app is on Spotify's **Personal tier** (owner + 5 users, own playlists only). What this imposes on the code and on working sessions:

- **No Spotify Content stored or published**: no `spotifyId`, no `i.scdn.co` URL, no Spotify popularity/genres in `knownTracks.json` or any tracked file. The `spotifyId` the API responses carry comes from ReccoBeats at request time (`spotify-links.js`) and lives in memory only — the user was told this is a reading of the terms, not legal advice. A playlist import only tells the pipeline *which titles to look up*; the data written comes from Deezer, iTunes, getsongbpm, Songstats, ReccoBeats or djay.
- **No Spotify Content sent to third parties**: never query ReccoBeats, Songstats or anyone else with a Spotify ID — use the ISRC.
- **No Spotify Content into AI tools** (Terms IV.4): from 2027-01-07, don't read Spotify API responses or a freshly imported `catalog-input.json` in an assistant session. Working on the code that calls Spotify is fine.
- The client secret must never be in the repo (`.env` is gitignored). The app is suspended after 90 days without API activity.
- The git history before 2026-12-11 still contains the old Spotify IDs; it was deliberately not rewritten.

## Conventions

- ES modules everywhere (`"type": "module"` in `package.json`).
- User-facing strings (status messages, score reasons, log output) are in French — preserve the language when editing.
- Track identity across the codebase is `normalize(artist) + normalize(title)`, with `normalize()` stripping accents, parentheticals, "feat./ft./with", remix/edit/version suffixes, and punctuation. Several files duplicate this function — keep them in sync when changing matching behavior.
