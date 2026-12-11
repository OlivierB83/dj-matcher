/**
 * catalog-builder.js
 *
 * Ajoute au catalogue les titres de catalog-input.json (import de tes
 * playlists, réduit à titre / artiste / ISRC) qui n'y sont pas encore.
 *
 * Chaque titre est d'abord retrouvé chez Deezer, puis passe par la même
 * cascade que /api/add-track (djay-enrich.js#buildNewTrack) : getsongbpm,
 * Songstats par ISRC (payant, seulement s'il manque le BPM ou la clé),
 * ReccoBeats par ISRC. L'entrée écrite ne contient que des données Deezer
 * et celles des sources de BPM : rien de ce que renvoie Spotify n'est
 * conservé ni transmis, la playlist ne sert qu'à dire quels titres chercher.
 *
 *   node catalog-builder.js
 */

import fs from "fs";
import "dotenv/config";
import { buildNewTrack, songstatsCallCount } from "./djay-enrich.js";
import { canonicalKey } from "./track-identity.js";

const INPUT_FILE = "./catalog-input.json";
const KNOWN_FILE = "./knownTracks.json";
const FAILURES_FILE = "./catalog-failures.json";

const MAX_TRACKS_PER_RUN = 500;
const DELAY_MS = 120;

function normalize(text) {
  return String(text || "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\(.*?\)/g, "")
    .replace(/\[.*?\]/g, "")
    .replace(/feat\..*/gi, "")
    .replace(/ft\..*/gi, "")
    .replace(/with .*/gi, "")
    .replace(/- remix.*/gi, "")
    .replace(/- radio edit.*/gi, "")
    .replace(/- edit.*/gi, "")
    .replace(/version.*/gi, "")
    .replace(/[^\p{L}\p{N}\s]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

function readJson(file, fallback = []) {
  if (!fs.existsSync(file)) return fallback;

  const content = fs.readFileSync(file, "utf8").trim();

  if (!content) return fallback;

  return JSON.parse(content);
}

function writeJson(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

function alreadyKnown(knownTracks, candidate) {
  const canon = canonicalKey(candidate.artist, candidate.title);

  return knownTracks.find(
    (track) =>
      (normalize(track.title) === normalize(candidate.title) &&
        normalize(track.artist) === normalize(candidate.artist)) ||
      canonicalKey(track.artist, track.title) === canon ||
      (candidate.deezerId && track.deezerId === candidate.deezerId)
  );
}

// Ramène le BPM dans la plage 70–180 (les analyseurs se trompent souvent
// d'un facteur 2).
function normalizeBpm(bpm) {
  let value = Number(bpm);

  if (!value) return null;

  if (value > 180) value = value / 2;
  if (value < 70) value = value * 2;

  return Math.round(value);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  const inputTracks = readJson(INPUT_FILE, []);
  const knownTracks = readJson(KNOWN_FILE, []);
  const failures = [];
  const addedBy = {};

  console.log(`Catalogue actuel : ${knownTracks.length}`);
  console.log(`Input : ${inputTracks.length} titres`);
  console.log(`Traitement max : ${MAX_TRACKS_PER_RUN} titres`);
  console.log("");

  let added = 0;
  let skipped = 0;
  let failed = 0;

  const tracksToProcess = inputTracks.slice(0, MAX_TRACKS_PER_RUN);

  for (const [index, track] of tracksToProcess.entries()) {
    const position = `${index + 1}/${tracksToProcess.length}`;

    if (alreadyKnown(knownTracks, track)) {
      console.log(
        `⏭️  ${position} Déjà présent : ${track.title} — ${track.artist}`
      );
      skipped++;
      continue;
    }

    console.log(`🔎 ${position} ${track.title} — ${track.artist}`);

    const entry = await buildNewTrack(track.artist, track.title, {}, {
      isrc: track.isrc,
      source: "playlist_import",
      deezerNames: true,
      songstatsForGenres: false,
      patient: true,
    });

    if (!entry) {
      console.log(`❌ Non trouvé : ${track.title} — ${track.artist}`);
      failures.push({
        title: track.title,
        artist: track.artist,
        isrc: track.isrc || null,
        reason: "not_found",
      });
      failed++;
    } else if (alreadyKnown(knownTracks, entry)) {
      // Deezer nomme parfois le titre autrement que la playlist.
      console.log(`⏭️  Déjà présent sous le nom Deezer : ${entry.title} — ${entry.artist}`);
      skipped++;
    } else {
      entry.bpm = normalizeBpm(entry.bpm);
      knownTracks.push(entry);
      writeJson(KNOWN_FILE, knownTracks);
      addedBy[entry.bpmSource] = (addedBy[entry.bpmSource] || 0) + 1;
      console.log(`✅ ${entry.title} — ${entry.artist} (${entry.bpm} BPM, ${entry.key})`);
      added++;
    }

    await sleep(DELAY_MS);
  }

  writeJson(FAILURES_FILE, failures);

  // La liste importée n'est qu'un fichier de travail : une fois tous ses
  // titres traités, on la vide pour ne pas garder de copie de la playlist.
  if (inputTracks.length <= MAX_TRACKS_PER_RUN) {
    writeJson(INPUT_FILE, []);
  } else {
    writeJson(INPUT_FILE, inputTracks.slice(MAX_TRACKS_PER_RUN));
    console.log("");
    console.log(
      `Il reste ${inputTracks.length - MAX_TRACKS_PER_RUN} titres à traiter : relance node catalog-builder.js`
    );
  }

  const songstatsRequests = songstatsCallCount();

  console.log("");
  console.log("Terminé.");
  console.log(`Ajoutés : ${added}`);
  console.log(`Déjà présents : ${skipped}`);
  console.log(`Échecs : ${failed}`);
  console.log(`Total catalogue : ${knownTracks.length}`);
  console.log("");
  console.log("Détail enrichissement (source du BPM) :");
  for (const [source, count] of Object.entries(addedBy)) {
    console.log(`Ajoutés via ${source} : ${count}`);
  }
  console.log(`Requêtes Songstats effectuées : ${songstatsRequests}`);
  console.log(
    `Coût estimé Songstats : ${(songstatsRequests * 0.01).toFixed(2)} €`
  );
  console.log(`Échecs sauvegardés dans : ${FAILURES_FILE}`);
}

main();
