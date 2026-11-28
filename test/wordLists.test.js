/**
 * test/wordLists.test.js
 * -----------------------------------------------------------------------------
 * Sanity checks for the editable word lists in server/data/, so a typo there
 * (an empty entry, a word that vanishes when normalized) fails `npm test`
 * instead of showing up in a live game.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { POOL } = require('../server/data/drawingWords');
const { ADJECTIVES, NOUNS } = require('../server/data/roomCodeWords');
const { formatRoomCode, generateRoomCode } = require('../server/game/roomCodes');
const { normalizeRoomCode } = require('../shared/text');

test('every drawing word is non-empty', () => {
  const blank = POOL.filter((word) => typeof word !== 'string' || !word.trim());
  assert.deepEqual(blank, [], 'empty entries in server/data/drawingWords.js');
});

test('every room-code word still has letters after normalizing', () => {
  for (const word of [...ADJECTIVES, ...NOUNS]) {
    assert.ok(normalizeRoomCode(word).length > 0, `"${word}" normalizes to nothing`);
  }
});

test('every possible room code can be joined by typing what the host sees', () => {
  for (const adjective of ADJECTIVES) {
    for (const noun of NOUNS) {
      const code = normalizeRoomCode(adjective + noun);
      const shown = formatRoomCode(code);
      assert.equal(normalizeRoomCode(shown), code, `${adjective} + ${noun} -> shown as "${shown}"`);
    }
  }
});

test('display keeps the words as written: spaces and Nordic letters', () => {
  assert.equal(formatRoomCode(normalizeRoomCode('Lur' + 'Auditør')), 'LUR AUDITØR');
  assert.equal(formatRoomCode(normalizeRoomCode('Smart' + 'QA analyst')), 'SMART QA ANALYST');
});

test('æ/ø/å can be typed with or without the special letters', () => {
  const code = normalizeRoomCode('Lur' + 'Auditør');
  assert.equal(normalizeRoomCode('lur auditør'), code);
  assert.equal(normalizeRoomCode('LURAUDITOR'), code);
  assert.equal(normalizeRoomCode('Blåbær'), 'blabaer');
});

test('generated codes are lower-case letters only', () => {
  for (let i = 0; i < 50; i += 1) {
    assert.match(generateRoomCode(() => false), /^[a-z]+$/);
  }
});
