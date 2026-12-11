/**
 * djay-enrich.js
 *
 * Per-track enrichment used by djay-ax-import.js when committing new
 * tracks pulled from djay. Given a minimal { artist, title, bpm, key }
 * (where BPM + key are djay-confirmed and treated as ground truth),
 * this fills in the remaining catalog metadata:
 *
 *   deezerId, isrc, album, year, image, popularity  ← Deezer (deezer.js)
 *   danceability                    ← ReccoBeats, queried by ISRC
 *   genres (with genresSource)      ← getsongbpm primary, songstats fallback
 *
 * BPM and key are never touched. Everything is best-effort: if a source
 * fails for a given track we just move on; the track still gets written
 * with whatever fields we could resolve.
 *
 * Exposes async enrichTrack(track, opts) which MUTATES the passed object
 * and also returns it.
 *
 * Aucune donnée Spotify : ni appel à l'API Spotify, ni identifiant Spotify
 * stocké ou transmis (conditions développeur Spotify du 7 janvier 2027,
 * qui interdisent de conserver des contenus Spotify et de les transférer
 * à des tiers). L'identifiant pivot est l'ISRC fourni par Deezer.
 */

import "dotenv/config";
import fs from "fs";
import { normalize, primaryArtist } from "./track-identity.js";
import { toCamelot } from "./scoring.js";
import { findTrack as findDeezerTrack, DeezerLimited } from "./deezer.js";

const GETSONGBPM_API_KEY = process.env.GETSONGBPM_API_KEY;
const SONGSTATS_API_KEY = process.env.SONGSTATS_API_KEY;

const SONGSTATS_USAGE_LOG_FILE = "./songstats-usage-log.json";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Mirrors catalog-builder.js — every Songstats call is paid (~0.01 €),
// so every call gets a journal entry. `node songstats-usage-report.js`
// reads this file to show monthly + lifetime totals.
let songstatsCalls = 0;

/** Nombre d'appels Songstats (payants) faits par ce processus. */
export function songstatsCallCount() {
  return songstatsCalls;
}

function logSongstatsRequest(track, caller = "djay-enrich") {
  songstatsCalls++;
  let logs = [];
  if (fs.existsSync(SONGSTATS_USAGE_LOG_FILE)) {
    const content = fs.readFileSync(SONGSTATS_USAGE_LOG_FILE, "utf8").trim();
    if (content) logs = JSON.parse(content);
  }
  const now = new Date();
  logs.push({
    date: now.toISOString(),
    month: now.toISOString().slice(0, 7),
    title: track.title,
    artist: track.artist,
    isrc: track.isrc || null,
    caller,
  });
  fs.writeFileSync(SONGSTATS_USAGE_LOG_FILE, JSON.stringify(logs, null, 2));
}

// Dernier code HTTP observé par source à clé. Une clé refusée (401/403)
// faisait échouer la cascade sans aucune trace : l'app répondait seulement
// « Impossible d'enrichir ce titre ». C'est maintenant journalisé, repris
// dans le message d'échec de /api/add-track et visible dans /api/sources-status.
const SOURCE_LABELS = { getsongbpm: "GetSongBPM", songstats: "Songstats" };
const sourceHealth = {
  getsongbpm: { configured: Boolean(GETSONGBPM_API_KEY), lastStatus: null, lastAt: null },
  songstats: { configured: Boolean(SONGSTATS_API_KEY), lastStatus: null, lastAt: null },
};

const isKeyRejected = (httpStatus) => httpStatus === 401 || httpStatus === 403;

function noteSource(name, httpStatus) {
  const h = sourceHealth[name];
  if (isKeyRejected(httpStatus) && !isKeyRejected(h.lastStatus)) {
    console.error(`[${name}] clé d'API refusée (HTTP ${httpStatus}) : vérifier la variable d'environnement du serveur`);
  }
  h.lastStatus = httpStatus;
  h.lastAt = new Date().toISOString();
}

/** Noms lisibles des sources dont la clé a été refusée depuis `sinceMs` (pour les messages d'erreur). */
export function rejectedSources(sinceMs = 0) {
  return Object.keys(sourceHealth)
    .filter((name) => isKeyRejected(sourceHealth[name].lastStatus) && Date.parse(sourceHealth[name].lastAt) >= sinceMs)
    .map((name) => SOURCE_LABELS[name]);
}

// Strip djay's truncation ellipsis and parentheticals so the getsongbpm
// query matches more cases.
function cleanForQuery(s) {
  return String(s || "")
    .replace(/\s*[.…]{1,}$/u, "")
    .replace(/\(feat\..*?\)/gi, "")
    .replace(/\(ft\..*?\)/gi, "")
    .replace(/"/g, "")
    .trim();
}

/**
 * Build a Map<normalised primary artist, { genres, source }> from the
 * catalog. Used to short-circuit the API cascade when we already know
 * an artist's genres from a previous enrichment — typically the case
 * after the first run: most multi-artist djay tracks share their
 * primary artist with an existing single-artist catalog entry.
 *
 * Songstats spend reduction is the whole point. Once "Camila Cabello"
 * is in the catalog with genres, every future track of hers — solo or
 * collab — gets her genres for free.
 */
export function buildArtistGenresCache(catalog) {
  const cache = new Map();
  for (const t of catalog) {
    if (!t.genres?.length || !t.artist) continue;
    const key = normalize(primaryArtist(t.artist));
    if (!key) continue;
    // Don't overwrite. The first hit wins — usually fine, and avoids
    // making the cache depend on catalog ordering.
    if (!cache.has(key)) {
      cache.set(key, { genres: t.genres, source: t.genresSource || t.source || "catalog" });
    }
  }
  return cache;
}

/**
 * Fiche ReccoBeats d'un morceau. `id` est un ISRC : /v1/track?ids= les
 * accepte directement (vérifié le 2026-12-11), ce qui évite tout passage
 * par un identifiant Spotify.
 */
async function reccobeatsLookup(id) {
  const r = await fetch(`https://api.reccobeats.com/v1/track?ids=${encodeURIComponent(id)}`);
  if (!r.ok) return null;
  const data = await r.json();
  const t = data.content?.[0];
  if (!t) return null;
  return { rbId: t.id };
}

async function reccobeatsAudioFeatures(rbId) {
  const r = await fetch(`https://api.reccobeats.com/v1/audio-features?ids=${rbId}`);
  if (!r.ok) return null;
  const data = await r.json();
  return data.content?.[0] || null;
}

async function getsongbpmGenres(artist, title) {
  const hit = await getsongbpmHit(artist, title);
  return hit?.artist?.genres?.length ? hit.artist.genres : null;
}

/** Returns the raw top hit from getsongbpm — used both for genres-only
 *  enrichment (existing flow) and for the BPM/key fallback in
 *  buildNewTrack when ReccoBeats had no audio-features for the track. */
async function getsongbpmHit(artist, title) {
  if (!GETSONGBPM_API_KEY) return null;
  const lookup = `song:${cleanForQuery(title)} artist:${primaryArtist(cleanForQuery(artist))}`;
  const url =
    `https://api.getsong.co/search/?api_key=${GETSONGBPM_API_KEY}` +
    `&type=both&lookup=${encodeURIComponent(lookup)}&limit=3`;
  const r = await fetch(url);
  noteSource("getsongbpm", r.status);
  if (!r.ok) return null;
  const data = await r.json();
  return (data.search || [])[0] || null;
}

function normalizeBpmKeep(value) {
  const v = Number(value);
  if (!v || isNaN(v)) return null;
  return Math.round(v);
}

async function songstatsGenres(track) {
  const info = await songstatsFullLookup(track);
  return info?.genres?.length ? info.genres : null;
}

/** Returns { genres, bpm, keyTraditional (e.g. "Cm" / "F#"), danceability }
 *  from Songstats, queried by ISRC. PAID, so we only reach this path when
 *  we really need to. */
async function songstatsFullLookup(track) {
  if (!SONGSTATS_API_KEY || !track.isrc) return null;
  // Log BEFORE the call so even network failures count.
  logSongstatsRequest(track);
  const url = `https://api.songstats.com/enterprise/v1/tracks/info?isrc=${encodeURIComponent(track.isrc)}`;
  const r = await fetch(url, {
    headers: { Accept: "application/json", apikey: SONGSTATS_API_KEY },
  });
  noteSource("songstats", r.status);
  if (!r.ok) return null;
  const data = await r.json();
  const info = data.track_info || {};
  const analysis = Object.fromEntries(
    (data.audio_analysis || []).map((item) => [item.key, item.value])
  );
  return {
    genres: info.genres || [],
    bpm: normalizeBpmKeep(analysis.tempo),
    keyTraditional: analysis.key || null,
    danceability: toUnitInterval(analysis.danceability),
  };
}

/** Dansabilité ramenée à 0–1 (getsongbpm la donne sur 100), ou null. */
function toUnitInterval(value) {
  if (value == null || value === "") return null;
  const v = Number(value);
  if (!Number.isFinite(v) || v < 0) return null;
  return v > 1 ? Math.min(1, v / 100) : v;
}

// ReccoBeats key codes: pitch class 0-11 (C=0, …, B=11) + mode (0=minor,
// 1=major) → Camelot (1A-12B), même correspondance que Mixed In Key.
const RECCOBEATS_KEY_TO_CAMELOT = {
  "0_1": "8B",  "0_0": "5A",
  "1_1": "3B",  "1_0": "12A",
  "2_1": "10B", "2_0": "7A",
  "3_1": "5B",  "3_0": "2A",
  "4_1": "12B", "4_0": "9A",
  "5_1": "7B",  "5_0": "4A",
  "6_1": "2B",  "6_0": "11A",
  "7_1": "9B",  "7_0": "6A",
  "8_1": "4B",  "8_0": "1A",
  "9_1": "11B", "9_0": "8A",
  "10_1": "6B", "10_0": "3A",
  "11_1": "1B", "11_0": "10A",
};

function reccobeatsKeyToCamelot(key, mode) {
  if (key == null || mode == null || key < 0 || key > 11) return null;
  return RECCOBEATS_KEY_TO_CAMELOT[`${key}_${mode}`] || null;
}

/** Tempo / clé / dansabilité ReccoBeats pour un ISRC (gratuit). */
async function reccobeatsFeatures(isrc) {
  const lookup = await reccobeatsLookup(isrc);
  if (!lookup?.rbId) return null;
  const feat = await reccobeatsAudioFeatures(lookup.rbId);
  if (!feat) return null;
  return {
    bpm: feat.tempo ? Math.round(feat.tempo) : null,
    key: reccobeatsKeyToCamelot(feat.key, feat.mode),
    danceability: feat.danceability ?? null,
  };
}

/** Rang Deezer (0…1 000 000) → popularité 0…100, comme refresh-popularity-deezer.js. */
function rankToPopularity(rank) {
  return Math.max(0, Math.min(100, Math.round(rank / 10000)));
}

/**
 * Recherche Deezer tolérante au limiteur partagé de deezer.js : en
 * traitement par lot (`patient`), on attend la fenêtre suivante au lieu
 * de compter le titre comme introuvable.
 */
async function findOnDeezer(artist, title, { isrc, patient = false } = {}) {
  try {
    return await findDeezerTrack(artist, title, { isrc });
  } catch (e) {
    if (!(e instanceof DeezerLimited) || !patient) return null;
    await sleep(5500);
    try { return await findDeezerTrack(artist, title, { isrc }); } catch { return null; }
  }
}

/** Valide une clé saisie ("8A", "Am", "F#") → Camelot, ou null. */
export function parseKeyInput(raw) {
  const v = String(raw || "").trim().toUpperCase();
  if (/^(1[0-2]|[1-9])[AB]$/.test(v)) return v;
  return toCamelot(String(raw || "").trim()) || null;
}

/**
 * Build a brand-new catalog entry from just (artist, title). Used by
 * /api/add-track when the iOS app surfaces a Shazam match that isn't in
 * the catalogue yet, and by catalog-builder.js for playlist imports.
 * Zéro Spotify, l'ISRC Deezer sert de pivot :
 *   1. Deezer      → deezerId, isrc, album, year, cover, popularity (rang), BPM éventuel
 *   2. getsongbpm  → BPM + clé (+ genres, dansabilité)
 *   3. Songstats   → BPM + clé + genres + dansabilité (payant), par ISRC
 *   4. ReccoBeats  → tempo + clé + dansabilité, par ISRC (gratuit)
 * `manual` = { bpm, key } saisis par le DJ dans l'app quand aucune source
 * n'a la réponse : ils priment et évitent les appels payants.
 *
 * `opts` (import par lot) :
 *   isrc               — ISRC connu, essayé en premier chez Deezer
 *   source             — valeur du champ `source` ("ios_added" par défaut)
 *   deezerNames        — l'entrée prend l'artiste et le titre de Deezer au
 *                        lieu des chaînes reçues
 *   songstatsForGenres — false : pas d'appel payant pour les seuls genres
 *   patient            — attend le limiteur Deezer au lieu d'échouer
 *
 * Returns null if Deezer can't find the track (we need its ISRC / metadata)
 * OR if no BPM/key could be resolved (without those the entry is useless
 * for matching).
 */
export async function buildNewTrack(artist, title, manual = {}, opts = {}) {
  // 1. Deezer — doit trouver le morceau pour que la suite ait un sens
  const dz = await findOnDeezer(artist, title, { isrc: opts.isrc, patient: opts.patient });
  if (!dz) {
    console.log(`[add-track] Deezer miss for "${artist} — ${title}"`);
    return null;
  }

  const entry = {
    artist: opts.deezerNames && dz.artist ? dz.artist : artist,
    title: opts.deezerNames && dz.title ? dz.title : title,
    deezerId: dz.deezerId,
    isrc: dz.isrc || null,
    album: dz.album || null,
    year: dz.year || null,
    image: dz.image || null,
    imageSource: dz.image ? "deezer" : undefined,
    deezerRank: dz.rank ?? null,
    popularity: dz.rank != null ? rankToPopularity(dz.rank) : null,
    popularitySource: dz.rank != null ? "deezer" : undefined,
    source: opts.source || "ios_added",
  };

  // 0. Saisie manuelle du DJ : prime sur tout
  if (manual.bpm) { entry.bpm = manual.bpm; entry.bpmSource = "manual"; }
  if (manual.key) { entry.key = manual.key; entry.keySource = "manual"; }

  const setDanceability = (value, source) => {
    if (entry.danceability != null || value == null) return;
    entry.danceability = value;
    entry.danceabilitySource = source;
  };

  // 2. getsongbpm : BPM + clé (notation traditionnelle → Camelot) + genres
  try {
    const hit = await getsongbpmHit(entry.artist, entry.title);
    if (hit) {
      if (!entry.bpm && hit.tempo) {
        const v = normalizeBpmKeep(hit.tempo);
        if (v) { entry.bpm = v; entry.bpmSource = "getsongbpm"; }
      }
      if (!entry.key && hit.key_of) {
        const cam = toCamelot(hit.key_of);
        if (cam) { entry.key = cam; entry.keySource = "getsongbpm"; }
      }
      if (hit.artist?.genres?.length) {
        entry.genres = hit.artist.genres;
        entry.genresSource = "getsongbpm";
      }
      setDanceability(toUnitInterval(hit.danceability), "getsongbpm");
    }
  } catch { /* best-effort */ }

  // BPM Deezer en repli seulement : souvent absent (0) et moins fiable.
  if (!entry.bpm && dz.bpm) {
    entry.bpm = normalizeBpmKeep(dz.bpm);
    entry.bpmSource = "deezer";
  }

  // 3. Songstats (payant) : uniquement s'il manque encore BPM ou clé,
  //    ou les genres — et seulement avec un ISRC.
  const wantsGenres = opts.songstatsForGenres !== false && !entry.genres?.length;
  if (entry.isrc && (!entry.bpm || !entry.key || wantsGenres)) {
    try {
      const info = await songstatsFullLookup(entry);
      if (info) {
        if (!entry.bpm && info.bpm) { entry.bpm = info.bpm; entry.bpmSource = "songstats"; }
        if (!entry.key && info.keyTraditional) {
          const cam = toCamelot(info.keyTraditional);
          if (cam) { entry.key = cam; entry.keySource = "songstats"; }
        }
        if (info.genres?.length && !entry.genres?.length) {
          entry.genres = info.genres;
          entry.genresSource = "songstats";
        }
        setDanceability(info.danceability, "songstats");
      }
    } catch { /* best-effort */ }
  }

  // 4. ReccoBeats par ISRC (gratuit) : dernier recours pour le BPM et la
  //    clé, y compris quand Songstats est indisponible.
  if (entry.isrc && (!entry.bpm || !entry.key)) {
    try {
      const f = await reccobeatsFeatures(entry.isrc);
      if (f) {
        if (!entry.bpm && f.bpm) { entry.bpm = f.bpm; entry.bpmSource = "reccobeats"; }
        if (!entry.key && f.key) { entry.key = f.key; entry.keySource = "reccobeats"; }
        setDanceability(f.danceability, "reccobeats");
      }
    } catch { /* best-effort */ }
  }

  if (!entry.bpm || !entry.key) {
    console.log(
      `[add-track] No BPM/key for "${artist} — ${title}" (deezer ✓ bpm=${entry.bpmSource ?? "?"} key=${entry.keySource ?? "?"})`
    );
    return null;
  }

  // Pas de champs undefined dans le catalogue
  for (const k of Object.keys(entry)) if (entry[k] === undefined) delete entry[k];

  console.log(
    `[add-track] OK "${entry.artist} — ${entry.title}" → ${entry.bpm}/${entry.key} ` +
    `(bpm=${entry.bpmSource}, key=${entry.keySource}, genres=${entry.genresSource ?? "none"})`
  );
  return entry;
}

export async function enrichTrack(track, opts = {}) {
  const throttle = opts.throttleMs ?? 200;
  const artistGenresCache = opts.artistGenresCache;

  // 1. Deezer → deezerId / isrc / album / year / pochette / popularité
  const dz = await findOnDeezer(track.artist, track.title, { patient: true });
  if (dz) {
    track.deezerId = dz.deezerId;
    if (dz.isrc) track.isrc = dz.isrc;
    track.album = dz.album || null;
    track.year = dz.year || null;
    if (dz.image) {
      track.image = dz.image;
      track.imageSource = "deezer";
    }
    if (dz.rank != null) {
      track.deezerRank = dz.rank;
      track.popularity = rankToPopularity(dz.rank);
      track.popularitySource = "deezer";
    }
  }
  await sleep(throttle);

  // 2. ReccoBeats par ISRC → danceability
  if (track.isrc) {
    try {
      const f = await reccobeatsFeatures(track.isrc);
      if (f?.danceability != null) {
        track.danceability = f.danceability;
        track.danceabilitySource = "reccobeats";
      }
      await sleep(throttle);
    } catch {
      // best-effort, ignore
    }
  }

  // 3. Local artist-genres cache (free, instant). Most multi-artist
  // tracks djay imports share their primary artist with a single-artist
  // catalog entry that was already enriched in a prior run — so we
  // skip the entire API cascade.
  let resolvedGenres = null;
  let genresSource = null;
  if (artistGenresCache) {
    const cached = artistGenresCache.get(normalize(primaryArtist(track.artist)));
    if (cached?.genres?.length) {
      resolvedGenres = cached.genres;
      genresSource = `cached:${cached.source}`;
    }
  }

  // 4. getsongbpm → genres (free; queried with primaryArtist so the
  // multi-artist djay strings actually resolve)
  if (!resolvedGenres) {
    try {
      const g = await getsongbpmGenres(track.artist, track.title);
      if (g) {
        resolvedGenres = g;
        genresSource = "getsongbpm";
      }
      await sleep(throttle);
    } catch {
      // best-effort, ignore
    }
  }

  // 5. Songstats fallback for genres (PAID, ~0.01 € per call). Only
  // reached when the cache and getsongbpm both came back empty.
  if (!resolvedGenres && track.isrc) {
    try {
      const g = await songstatsGenres(track);
      if (g) {
        resolvedGenres = g;
        genresSource = "songstats";
      }
      await sleep(throttle);
    } catch {
      // best-effort, ignore
    }
  }

  if (resolvedGenres) {
    track.genres = resolvedGenres;
    track.genresSource = genresSource;
    // Feed the result back into the live cache so the very next track
    // for the same primary artist in this run gets it for free, even if
    // the first hit had to pay Songstats.
    if (artistGenresCache) {
      const key = normalize(primaryArtist(track.artist));
      if (key && !artistGenresCache.has(key)) {
        artistGenresCache.set(key, { genres: resolvedGenres, source: genresSource });
      }
    }
  }

  return track;
}

// ───────── Contrôle actif des sources (GET /api/sources-status) ─────────
//
// Vérifie, sans rien écrire au catalogue, que chaque maillon de la cascade
// de buildNewTrack répond et accepte la clé du serveur. Titre témoin :
// Daft Punk — One More Time.
const CHECK = { deezerId: 3135553, isrc: "GBDUW0000053" };
const CHECK_TIMEOUT_MS = 10_000;
const FREE_CHECK_TTL_MS = 60_000;
// Songstats est payant (~0,01 € l'appel) et la route est publique : un bon
// résultat est gardé 6 h, un échec 5 min seulement, pour pouvoir revérifier
// vite après un changement de clé.
const SONGSTATS_OK_TTL_MS = 6 * 3600 * 1000;
const SONGSTATS_KO_TTL_MS = 5 * 60 * 1000;

let freeCheckCache = null;      // { at, value: { deezer, getsongbpm, reccobeats } }
let songstatsCheckCache = null; // { at, value }
let checkInFlight = null;

const failDetail = (httpStatus) => (isKeyRejected(httpStatus) ? "clé d'API refusée" : `HTTP ${httpStatus}`);

async function probe(check) {
  const checkedAt = new Date().toISOString();
  try {
    return { ...(await check()), checkedAt };
  } catch (e) {
    return { ok: false, status: null, detail: `injoignable (${e.message})`, checkedAt };
  }
}

async function checkDeezer() {
  const r = await fetch(`https://api.deezer.com/track/${CHECK.deezerId}`, { signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) });
  const j = await r.json().catch(() => null);
  const ok = r.ok && j?.id === CHECK.deezerId;
  return { ok, status: r.status, detail: ok ? "répond" : j?.error?.message || `HTTP ${r.status}` };
}

async function checkGetsongbpm() {
  if (!GETSONGBPM_API_KEY) return { ok: false, configured: false, status: null, detail: "GETSONGBPM_API_KEY absente" };
  const url =
    `https://api.getsong.co/search/?api_key=${GETSONGBPM_API_KEY}` +
    `&type=both&lookup=${encodeURIComponent("song:one more time artist:daft punk")}&limit=1`;
  const r = await fetch(url, { signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) });
  noteSource("getsongbpm", r.status);
  const j = r.ok ? await r.json().catch(() => null) : null;
  const ok = Array.isArray(j?.search) && j.search.length > 0;
  return { ok, configured: true, status: r.status, detail: ok ? "clé acceptée" : r.ok ? "réponse vide" : failDetail(r.status) };
}

async function checkSongstats() {
  if (!SONGSTATS_API_KEY) return { ok: false, configured: false, status: null, detail: "SONGSTATS_API_KEY absente" };
  logSongstatsRequest({ title: "One More Time", artist: "Daft Punk", isrc: CHECK.isrc }, "sources-status");
  const r = await fetch(`https://api.songstats.com/enterprise/v1/tracks/info?isrc=${CHECK.isrc}`, {
    headers: { Accept: "application/json", apikey: SONGSTATS_API_KEY },
    signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
  });
  noteSource("songstats", r.status);
  return { ok: r.ok, configured: true, status: r.status, detail: r.ok ? "clé acceptée" : failDetail(r.status) };
}

async function checkReccobeats() {
  const r = await fetch(`https://api.reccobeats.com/v1/track?ids=${CHECK.isrc}`, { signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) });
  const j = r.ok ? await r.json().catch(() => null) : null;
  const ok = Boolean(j?.content?.[0]?.id);
  return { ok, status: r.status, detail: ok ? "répond" : `HTTP ${r.status}` };
}

async function runSourceChecks() {
  const now = Date.now();
  if (!freeCheckCache || now - freeCheckCache.at > FREE_CHECK_TTL_MS) {
    const [deezer, getsongbpm, reccobeats] = await Promise.all([
      probe(checkDeezer), probe(checkGetsongbpm), probe(checkReccobeats),
    ]);
    freeCheckCache = { at: now, value: { deezer, getsongbpm, reccobeats } };
  }
  const songstatsTtl = songstatsCheckCache?.value.ok ? SONGSTATS_OK_TTL_MS : SONGSTATS_KO_TTL_MS;
  // Une clé refusée lors d'un vrai enrichissement périme un « bon » résultat gardé en cache.
  const staleOk = songstatsCheckCache?.value.ok && isKeyRejected(sourceHealth.songstats.lastStatus);
  if (!songstatsCheckCache || staleOk || now - songstatsCheckCache.at > songstatsTtl) {
    songstatsCheckCache = { at: now, value: await probe(checkSongstats) };
  }
  const { deezer, getsongbpm, reccobeats } = freeCheckCache.value;
  return { deezer, getsongbpm, songstats: songstatsCheckCache.value, reccobeats };
}

/** État { ok, status, detail, checkedAt } de Deezer, getsongbpm, Songstats et ReccoBeats. */
export function checkSources() {
  checkInFlight ??= runSourceChecks().finally(() => { checkInFlight = null; });
  return checkInFlight;
}
