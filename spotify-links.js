/**
 * spotify-links.js
 *
 * Lien direct « ouvrir dans Spotify » sans rien conserver de Spotify.
 *
 * Le catalogue ne contient plus d'identifiant Spotify (conditions
 * développeur Spotify du 7 janvier 2027, voir CLAUDE.md). Pour que l'app
 * iOS ouvre quand même le titre exact, le serveur retrouve l'identifiant
 * au moment où il répond, à partir de l'ISRC, chez ReccoBeats (gratuit,
 * /v1/track?ids= accepte les ISRC, 40 par appel). Aucun appel à l'API
 * Spotify, rien d'écrit dans le catalogue ni sur disque : seulement un
 * cache en mémoire d'une heure, perdu à chaque redémarrage.
 *
 * Tout est « au mieux » : si ReccoBeats tarde, ne connaît pas le titre
 * ou est en panne, l'app retombe sur la recherche Spotify.
 *
 *   SPOTIFY_LINKS=off   désactive la fonction sans toucher au code.
 */

const ENABLED = String(process.env.SPOTIFY_LINKS || "").toLowerCase() !== "off";

const API = "https://api.reccobeats.com/v1/track";
const CHUNK = 5;               // ISRC par appel (limite ReccoBeats : 40). Mesuré le 2026-12-11 : chaque ISRC
                               // ramène des dizaines de fiches, donc 6 petits lots en parallèle (~0,5 s)
                               // répondent plus vite qu'un seul gros (~1 s).
const WAIT_MS = 1200;          // attente maximale ajoutée à une réponse
const CALL_TIMEOUT_MS = 6000;  // un appel lent finit quand même de remplir le cache
const CACHE_TTL_MS = 60 * 60 * 1000;
const CACHE_MAX = 6000;
const PAUSE_AFTER_FAILURES = 3;
const PAUSE_MS = 2 * 60 * 1000;
const MARKET = "FR";

const ISRC_RE = /^[A-Z]{2}[A-Z0-9]{3}\d{7}$/;
const TRACK_URL_RE = /open\.spotify\.com\/track\/([A-Za-z0-9]{22})/;

const cache = new Map();     // ISRC → { id: string | null, at: number }
const inFlight = new Map();  // ISRC → Promise (appel en cours)
let failures = 0;
let pausedUntil = 0;

const stats = { calls: 0, errors: 0, lastError: null, lastErrorAt: null };

function cleanIsrc(raw) {
  const v = String(raw || "").trim().toUpperCase().replace(/-/g, "");
  return ISRC_RE.test(v) ? v : null;
}

function cached(isrc) {
  const hit = cache.get(isrc);
  if (!hit) return undefined;
  if (Date.now() - hit.at > CACHE_TTL_MS) {
    cache.delete(isrc);
    return undefined;
  }
  return hit.id;
}

function remember(isrc, id) {
  if (cache.size >= CACHE_MAX) {
    // Map garde l'ordre d'insertion : on retire le dixième le plus ancien.
    let n = Math.ceil(CACHE_MAX / 10);
    for (const k of cache.keys()) {
      cache.delete(k);
      if (--n <= 0) break;
    }
  }
  cache.set(isrc, { id, at: Date.now() });
}

/**
 * Un ISRC correspond souvent à plusieurs fiches Spotify (album, compilations,
 * versions retirées). On garde celle qui est disponible en France, puis la
 * plus populaire : c'est celle qui s'ouvrira et se lira vraiment.
 */
function rank(t) {
  const countries = String(t.availableCountries || "");
  const available = countries.includes(MARKET) ? 2 : countries ? 1 : 0;
  return available * 1000 + (Number(t.popularity) || 0);
}

async function fetchChunk(isrcs) {
  stats.calls++;
  try {
    const r = await fetch(`${API}?ids=${isrcs.join(",")}`, { signal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const data = await r.json();
    const best = new Map();
    for (const t of data.content || []) {
      const isrc = cleanIsrc(t.isrc);
      const id = TRACK_URL_RE.exec(String(t.href || ""))?.[1];
      if (!isrc || !id) continue;
      const score = rank(t);
      if (!best.has(isrc) || score > best.get(isrc).score) best.set(isrc, { id, score });
    }
    // Les ISRC absents de la réponse sont mémorisés aussi (null), pour ne
    // pas reposer la question à chaque liste.
    for (const isrc of isrcs) remember(isrc, best.get(isrc)?.id ?? null);
    failures = 0;
  } catch (e) {
    stats.errors++;
    stats.lastError = e.message;
    stats.lastErrorAt = new Date().toISOString();
    if (++failures >= PAUSE_AFTER_FAILURES) {
      // ReccoBeats en panne ou qui limite : on arrête de ralentir les réponses.
      pausedUntil = Date.now() + PAUSE_MS;
      failures = 0;
      console.warn(`spotify-links: ReccoBeats indisponible (${e.message}), pause de ${PAUSE_MS / 60000} min`);
    }
  } finally {
    for (const isrc of isrcs) inFlight.delete(isrc);
  }
}

/**
 * Identifiants Spotify pour une liste d'ISRC : Map ISRC (majuscules) → id.
 * N'échoue jamais ; les titres inconnus ou pas résolus à temps sont absents.
 */
export async function resolveSpotifyIds(isrcs, { waitMs = WAIT_MS } = {}) {
  const out = new Map();
  if (!ENABLED) return out;

  const wanted = [...new Set(isrcs.map(cleanIsrc).filter(Boolean))];
  const missing = [];
  const waiting = new Set();
  for (const isrc of wanted) {
    const hit = cached(isrc);
    if (hit !== undefined) continue;
    if (inFlight.has(isrc)) waiting.add(inFlight.get(isrc));
    else missing.push(isrc);
  }

  if (missing.length && Date.now() >= pausedUntil) {
    for (let i = 0; i < missing.length; i += CHUNK) {
      const chunk = missing.slice(i, i + CHUNK);
      const p = fetchChunk(chunk);
      for (const isrc of chunk) inFlight.set(isrc, p);
      waiting.add(p);
    }
  }

  if (waiting.size) {
    let timer;
    const deadline = new Promise((resolve) => { timer = setTimeout(resolve, waitMs); });
    await Promise.race([Promise.all(waiting), deadline]);
    clearTimeout(timer);
  }

  for (const isrc of wanted) {
    const id = cached(isrc);
    if (id) out.set(isrc, id);
  }
  return out;
}

/**
 * Pose `spotifyId` sur des objets destinés à la réponse HTTP. À n'appeler
 * que sur des copies (publicEntry) : jamais sur les entrées du catalogue,
 * qui sont réécrites sur GitHub.
 */
export async function attachSpotifyIds(items) {
  const list = items.filter(Boolean);
  const ids = await resolveSpotifyIds(list.map((t) => t.isrc));
  for (const t of list) {
    const id = ids.get(cleanIsrc(t.isrc));
    if (id) t.spotifyId = id;
  }
  return items;
}

/** État pour /api/sources-status (aucun appel réseau). */
export function spotifyLinksStatus() {
  return {
    enabled: ENABLED,
    cached: cache.size,
    paused: Date.now() < pausedUntil,
    ...stats,
  };
}
