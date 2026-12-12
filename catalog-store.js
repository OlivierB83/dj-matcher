/**
 * catalog-store.js — le catalogue en mémoire, avec GitHub comme stockage
 * durable (option gratuite retenue le 2026-09-20 pour la bêta).
 *
 * Problème : le disque de Render est éphémère, tout ajout fait par l'app
 * ("Ajouter au catalogue") disparaissait au redéploiement.
 *
 * Principe :
 *   - au démarrage, on charge knownTracks.json depuis la branche main de
 *     GitHub (source de vérité) par l'API, avec l'adresse raw puis le
 *     fichier local du déploiement en secours si GitHub ne répond pas ;
 *   - le catalogue vit ensuite en mémoire (plus de relecture/parse de 4 Mo
 *     à chaque requête) ;
 *   - chaque ajout est écrit localement ET mis en file ; au plus une fois
 *     par PUSH_DEBOUNCE_MS, la file est commitée sur main via l'API GitHub
 *     (message "[skip render] [vercel skip]" pour ne pas redéployer à
 *     chaque titre). En cas de conflit (le cron hebdo a commité entre
 *     temps), on repart de la version distante et on y rejoue les ajouts.
 *
 * Garde-fou (2026-12-12) : le serveur n'écrase jamais une version de
 * GitHub qu'il n'a pas lue. `baseSha` retient l'empreinte de la version
 * dont dérive le catalogue en mémoire, et chaque commit est envoyé avec
 * cette empreinte : si quelqu'un a commité entre temps, GitHub refuse
 * (409) et on se recale. Avant, l'empreinte était relue juste avant
 * l'envoi, donc GitHub acceptait toujours, et une instance partie d'une
 * copie périmée (raw.githubusercontent.com garde ~5 min en cache) annulait
 * sans erreur le dernier commit du catalogue au premier ajout.
 *
 * Config (variables d'environnement sur Render) :
 *   GITHUB_TOKEN  — fine-grained PAT, dépôt dj-matcher, permission
 *                   "Contents: read & write". Sans lui : mode local seul
 *                   (dev), les ajouts ne sont pas persistés au-delà du disque.
 *   GITHUB_REPO   — "OlivierB83/dj-matcher" par défaut
 *   GITHUB_BRANCH — "main" par défaut
 */

import fs from "fs";
import { canonicalKey } from "./track-identity.js";

const DB_FILE = "./knownTracks.json";
const REPO = process.env.GITHUB_REPO || "OlivierB83/dj-matcher";
const BRANCH = process.env.GITHUB_BRANCH || "main";
const TOKEN = process.env.GITHUB_TOKEN || "";
const PUSH_DEBOUNCE_MS = 60_000;
const RAW_URL = `https://raw.githubusercontent.com/${REPO}/${BRANCH}/knownTracks.json`;
const CONTENTS_URL = `https://api.github.com/repos/${REPO}/contents/knownTracks.json`;
const BLOB_URL = `https://api.github.com/repos/${REPO}/git/blobs`;

let tracks = [];
// Empreinte (sha du blob git) de la version GitHub dont dérive `tracks`.
// null = inconnue (GitHub injoignable, ou lecture de secours par raw) :
// le prochain commit commencera par se recaler sur la version distante.
let baseSha = null;
let pending = []; // opérations pas encore commitées sur GitHub : { op: "add", entry } | { op: "patch", key, fields }
let pushTimer = null;
let pushing = false;
const status = {
  source: "none",        // "github" | "local"
  loadedVia: "none",     // "api" | "raw" (secours, peut dater de 5 min) | "local"
  loadedAt: null,
  count: 0,
  githubEnabled: Boolean(TOKEN),
  pendingCount: 0,
  lastPushAt: null,
  lastPushResult: null,  // "ok" | message d'erreur
  lastCommitSha: null,
};

function ghHeaders(extra = {}) {
  return {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}),
    ...extra,
  };
}

/**
 * Version GitHub du catalogue et son empreinte, lues par l'API : toujours
 * à jour, contrairement à l'adresse raw. Le contenu est demandé par
 * empreinte, donc la paire { tracks, sha } est cohérente.
 */
async function fetchRemote() {
  const meta = await fetch(`${CONTENTS_URL}?ref=${BRANCH}`, { headers: ghHeaders(), signal: AbortSignal.timeout(20_000) });
  if (!meta.ok) throw new Error(`GitHub contents HTTP ${meta.status}`);
  const { sha } = await meta.json();
  if (!sha) throw new Error("empreinte du catalogue distant introuvable");
  const blob = await fetch(`${BLOB_URL}/${sha}`, {
    headers: ghHeaders({ Accept: "application/vnd.github.raw+json" }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!blob.ok) throw new Error(`GitHub blob HTTP ${blob.status}`);
  const data = await blob.json();
  if (!Array.isArray(data)) throw new Error("catalogue distant illisible");
  return { tracks: data, sha };
}

/** Secours au démarrage si l'API ne répond pas. Peut dater de 5 minutes : pas d'empreinte. */
async function fetchRemoteRaw() {
  const r = await fetch(RAW_URL, { signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(`GitHub raw HTTP ${r.status}`);
  const data = await r.json();
  if (!Array.isArray(data)) throw new Error("catalogue distant illisible");
  return { tracks: data, sha: null };
}

/** Un catalogue distant vide ou amputé ne doit jamais remplacer celui en mémoire. */
function plausible(remote, current) {
  return remote.length > 0 && remote.length >= Math.floor(current.length * 0.9);
}

function readLocal() {
  if (!fs.existsSync(DB_FILE)) return [];
  try { return JSON.parse(fs.readFileSync(DB_FILE, "utf8")); } catch { return []; }
}

function writeLocal() {
  try { fs.writeFileSync(DB_FILE, JSON.stringify(tracks, null, 2)); } catch (e) {
    console.error("catalog-store: écriture locale impossible :", e.message);
  }
}

/**
 * Démarrage en deux temps pour ne jamais bloquer l'écoute HTTP (Render
 * considère le déploiement échoué si le port n'est pas ouvert à temps) :
 *   1. initLocal() — synchrone, charge le fichier du déploiement ;
 *   2. refreshFromGitHub() — asynchrone, remplace par la version main
 *      (sauf si elle est vide ou amputée). À lancer après app.listen().
 */
export function initLocal() {
  tracks = readLocal();
  status.source = "local";
  status.loadedVia = "local";
  status.loadedAt = new Date().toISOString();
  status.count = tracks.length;
  console.log(`Catalogue local chargé : ${tracks.length} titres${TOKEN ? "" : " — GITHUB_TOKEN absent, ajouts non persistés sur GitHub"}`);
  return tracks;
}

export async function refreshFromGitHub() {
  const local = tracks;
  let remote = null;
  let via = "api";
  try {
    remote = await fetchRemote();
  } catch (e) {
    console.warn(`catalog-store: API GitHub indisponible au démarrage (${e.message}), essai par l'adresse raw`);
    try {
      remote = await fetchRemoteRaw();
      via = "raw";
    } catch (e2) {
      console.warn("catalog-store: GitHub injoignable au démarrage, fichier local conservé :", e2.message);
    }
  }
  // La version GitHub est la source de vérité : elle contient les ajouts
  // poussés depuis le dernier déploiement.
  if (remote && plausible(remote.tracks, local)) {
    tracks = pending.length ? mergeAdditions(remote.tracks, pending) : remote.tracks;
    baseSha = remote.sha;
    status.source = "github";
    status.loadedVia = via;
    if (tracks.length !== local.length) writeLocal();
  } else if (remote) {
    console.warn(`catalog-store: catalogue GitHub suspect (${remote.tracks.length} titres contre ${local.length} en local), fichier local conservé`);
  }
  status.loadedAt = new Date().toISOString();
  status.count = tracks.length;
  console.log(`Catalogue : ${tracks.length} titres (${status.source}, ${status.loadedVia})`);
  return tracks;
}

/** Tableau en mémoire (ne pas muter : utiliser append). */
export function getTracks() {
  return tracks;
}

export function getStatus() {
  return { ...status, pendingCount: pending.length, baseSha };
}

/**
 * Contrôle en lecture seule du jeton GitHub (pour /api/sources-status) :
 * un jeton expiré ne se voyait qu'au premier ajout perdu. GitHub renvoie
 * la date d'expiration des jetons à durée limitée dans un en-tête.
 */
export async function checkGitHub() {
  const checkedAt = new Date().toISOString();
  if (!TOKEN) {
    return { ok: false, configured: false, status: null, detail: "GITHUB_TOKEN absent : ajouts non persistés sur GitHub", checkedAt };
  }
  try {
    const r = await fetch(`https://api.github.com/repos/${REPO}`, { headers: ghHeaders(), signal: AbortSignal.timeout(15_000) });
    return {
      ok: r.ok,
      configured: true,
      status: r.status,
      detail: r.ok ? "jeton accepté" : r.status === 401 ? "jeton refusé (expiré ou révoqué)" : `HTTP ${r.status}`,
      tokenExpiresAt: r.headers.get("github-authentication-token-expiration"),
      lastPushResult: status.lastPushResult,
      checkedAt,
    };
  } catch (e) {
    return { ok: false, configured: true, status: null, detail: `injoignable (${e.message})`, checkedAt };
  }
}

/** Ajoute une entrée, écrit le fichier local, programme le commit GitHub. */
export function append(entry) {
  tracks.push(entry);
  pending.push({ op: "add", entry });
  status.count = tracks.length;
  writeLocal();
  schedulePush();
}

/**
 * Modifie des champs d'une entrée existante (ex. correction manuelle du
 * BPM). Même circuit de persistance que append. Renvoie l'entrée à jour.
 */
export function patch(index, fields) {
  const t = tracks[index];
  if (!t) return null;
  tracks[index] = { ...t, ...fields };
  pending.push({ op: "patch", key: canonicalKey(t.artist, t.title), fields });
  writeLocal();
  schedulePush();
  return tracks[index];
}

function schedulePush() {
  if (!TOKEN) return;
  if (pushTimer) return;
  pushTimer = setTimeout(() => { pushTimer = null; pushToGitHub().catch(() => {}); }, PUSH_DEBOUNCE_MS);
}

/**
 * Repart de la version GitHub et y rejoue les opérations en attente :
 * après l'appel, `tracks` = version distante + ce qui reste à commiter.
 */
async function rebaseOnRemote() {
  const remote = await fetchRemote();
  if (!plausible(remote.tracks, tracks)) {
    throw new Error(`catalogue GitHub suspect (${remote.tracks.length} titres contre ${tracks.length} en mémoire), rien n'est envoyé`);
  }
  tracks = mergeAdditions(remote.tracks, pending);
  baseSha = remote.sha;
  status.source = "github";
  status.loadedVia = "api";
  status.count = tracks.length;
  writeLocal();
}

/** Rejoue les opérations en attente sur `base` (ajouts sans doublons, corrections par clé canonique). */
function mergeAdditions(base, ops) {
  const out = base.slice();
  const index = new Map(out.map((t, i) => [canonicalKey(t.artist, t.title), i]));
  for (const o of ops) {
    if (o.op === "add") {
      const k = canonicalKey(o.entry.artist, o.entry.title);
      if (index.has(k)) continue;
      index.set(k, out.length);
      out.push(o.entry);
    } else if (o.op === "patch") {
      const i = index.get(o.key);
      if (i != null) out[i] = { ...out[i], ...o.fields };
    }
  }
  return out;
}

function describeOps(ops) {
  const adds = ops.filter((o) => o.op === "add").length;
  const patches = ops.filter((o) => o.op === "patch").length;
  return [adds ? `+${adds} titre(s)` : null, patches ? `${patches} correction(s)` : null].filter(Boolean).join(", ");
}

/** Commit des opérations en attente sur GitHub. Exporté pour un déclenchement manuel. */
export async function pushToGitHub() {
  if (!TOKEN || pushing || pending.length === 0) return getStatus();
  pushing = true;
  try {
    // Base inconnue : on se recale sur GitHub avant d'écrire quoi que ce soit.
    if (!baseSha) await rebaseOnRemote();
    for (let attempt = 0; attempt < 3; attempt++) {
      // `tracks` = version baseSha + toutes les opérations en attente : ce
      // commit les emporte toutes, y compris celles arrivées pendant un recalage.
      const batch = pending.slice();
      const body = {
        message: `[skip render] [vercel skip] catalog: ${describeOps(batch)} depuis l'app`,
        content: Buffer.from(JSON.stringify(tracks, null, 2)).toString("base64"),
        sha: baseSha,
        branch: BRANCH,
      };
      const r = await fetch(CONTENTS_URL, { method: "PUT", headers: ghHeaders({ "Content-Type": "application/json" }), body: JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
      if (r.ok) {
        const j = await r.json();
        baseSha = j.content?.sha || null;
        status.lastCommitSha = j.commit?.sha || null;
        status.lastPushAt = new Date().toISOString();
        status.lastPushResult = "ok";
        pending = pending.filter((p) => !batch.includes(p));
        console.log(`catalog-store: ${describeOps(batch)} commité(s) sur GitHub (${status.lastCommitSha?.slice(0, 7)})`);
        return getStatus();
      }
      if (r.status === 409 || r.status === 422) {
        // Quelqu'un (le cron hebdo, toi) a commité entre temps : on repart
        // de la version distante et on y rejoue tous les ajouts en attente.
        await rebaseOnRemote();
        continue;
      }
      throw new Error(`GitHub PUT HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
    }
    throw new Error("conflits GitHub répétés");
  } catch (e) {
    status.lastPushAt = new Date().toISOString();
    status.lastPushResult = e.message;
    console.error("catalog-store: push GitHub échoué :", e.message);
    // On réessaiera au prochain ajout ou via /api/catalog-status?push=1
    return getStatus();
  } finally {
    pushing = false;
    if (pending.length) schedulePush();
  }
}
