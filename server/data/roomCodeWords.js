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
  'Glad',
  'Irritert',
  'Smart',
  'Krevende',
  'Dokumentert',
  'Krass',
  'Slitsom',
  'Masete',
  'Erfaren',
  'Kreativ',
  'Lur',
  'Sporbar',
  'Holdbar',
];

/** Nouns used as the remaining word(s). */
const NOUNS = [
  'Auditør',
  'Teamleder',
  'QA analyst',
  'Kollega',
  'Lønningspils',
  'Karaoke',
  'Site Director',
  'Prosedyre',
  'Nestenulykke',
  'CAPA',
  'Miljøkontroll',
  'zebra',
];

module.exports = { ADJECTIVES, NOUNS };
