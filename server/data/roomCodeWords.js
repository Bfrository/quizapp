/**
 * server/data/roomCodeWords.js
 * -----------------------------------------------------------------------------
 * WORD LIST #1 of 2 -- the pool room codes are built from.
 *
 * Room codes are letters only and case-insensitive, so every entry here must
 * be plain a-z with no spaces, hyphens or accents.
 *
 * A code is `ROOM_CODE_WORD_COUNT` words joined together, e.g.
 * "brave" + "panda" => "bravepanda", displayed to the host as "BRAVE PANDA".
 *
 * This is a deliberately small placeholder list -- expand it freely. With N
 * words and 2-word codes you get N^2 combinations (60 words => 3,600), which is
 * plenty for local play; grow the list if you ever run many concurrent rooms.
 * Keep the words short, common and easy to say out loud over a video call.
 */

/** Adjectives used as the first word. */
const ADJECTIVES = [
  'brave',
  'calm',
  'clever',
  'cosmic',
  'crisp',
  'eager',
  'fuzzy',
  'gentle',
  'golden',
  'happy',
  'jolly',
  'lucky',
  'mighty',
  'noble',
  'quiet',
  'rapid',
  'shiny',
  'silly',
  'sunny',
  'swift',
  'tidy',
  'witty',
  'zesty',
  'bold',
];

/** Nouns used as the remaining word(s). */
const NOUNS = [
  'anchor',
  'badger',
  'cactus',
  'castle',
  'comet',
  'dragon',
  'falcon',
  'forest',
  'harbor',
  'island',
  'jungle',
  'kettle',
  'lantern',
  'meadow',
  'otter',
  'panda',
  'pepper',
  'planet',
  'rocket',
  'salmon',
  'sparrow',
  'thunder',
  'tiger',
  'violet',
  'walnut',
  'zebra',
];

module.exports = { ADJECTIVES, NOUNS };
