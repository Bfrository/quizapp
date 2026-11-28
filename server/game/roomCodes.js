/**
 * server/game/roomCodes.js
 * -----------------------------------------------------------------------------
 * Generates memorable, letters-only room codes from the curated word list in
 * server/data/roomCodeWords.js.
 */

const crypto = require('crypto');
const config = require('../config');
const { ADJECTIVES, NOUNS } = require('../data/roomCodeWords');
const { normalizeRoomCode } = require('../../shared/text');

/** Cryptographically-unbiased random index in [0, max). */
function randomIndex(max) {
  return crypto.randomInt(0, max);
}

function pick(list) {
  return list[randomIndex(list.length)];
}

/**
 * Build one candidate code: an adjective followed by noun(s).
 * With ROOM_CODE_WORD_COUNT = 2 you get "bravepanda"; with 3, "bravepandarocket".
 */
function buildCode() {
  const words = [pick(ADJECTIVES)];
  const extra = Math.max(1, config.ROOM_CODE_WORD_COUNT - 1);
  for (let i = 0; i < extra; i += 1) words.push(pick(NOUNS));
  return normalizeRoomCode(words.join(''));
}

/**
 * Generate a code that is not already in use.
 *
 * @param {(code: string) => boolean} isTaken predicate supplied by the store
 * @returns {string} normalized (lower-case, letters-only) room code
 * @throws if no free code was found after ROOM_CODE_MAX_ATTEMPTS tries
 */
function generateRoomCode(isTaken) {
  for (let attempt = 0; attempt < config.ROOM_CODE_MAX_ATTEMPTS; attempt += 1) {
    const code = buildCode();
    if (!isTaken(code)) return code;
  }
  throw new Error(
    'Could not generate a free room code -- expand the word list in server/data/roomCodeWords.js'
  );
}

/**
 * Human-friendly rendering of a stored code: "bravepanda" -> "BRAVE PANDA".
 * Purely cosmetic; the wire format is always the normalized form.
 */
function formatRoomCode(code) {
  const words = splitIntoWords(code);
  return words.join(' ').toUpperCase();
}

/**
 * Every list word as { key, display }: `key` is its normalized form (what it
 * contributes to a stored code), `display` is the word as written in the list.
 * Matching on `key` is what lets list words with capitals, spaces or æ/ø/å
 * ("Site Director", "Auditør") be found again and shown as written.
 * Longest first, for the greedy split below.
 */
const VOCABULARY = [...ADJECTIVES, ...NOUNS]
  .map((word) => ({ key: normalizeRoomCode(word), display: word }))
  .filter((entry) => entry.key.length > 0)
  .sort((a, b) => b.key.length - a.key.length);

/** Best-effort split of a joined code back into its source words. */
function splitIntoWords(code) {
  const remaining = String(code || '');
  const out = [];
  let cursor = 0;
  // Greedily match the longest known word at each position. Falls back to
  // returning the raw code if it wasn't built from the current word lists.
  while (cursor < remaining.length) {
    const match = VOCABULARY.find((entry) => remaining.startsWith(entry.key, cursor));
    if (!match) return [remaining];
    out.push(match.display);
    cursor += match.key.length;
  }
  return out.length ? out : [remaining];
}

module.exports = { generateRoomCode, formatRoomCode };
