/**
 * server/data/drawingWords.js
 * -----------------------------------------------------------------------------
 * WORD LIST #2 of 2 -- the pool of secret words handed out in drawing rounds.
 *
 * Unlike room codes these are shown to humans only, so spaces and punctuation
 * are fine ("ice cream" works). Keep them drawable in ~60 seconds by someone
 * who cannot draw.
 *
 * Swapping the source: everything goes through `drawWords(count)` below, so to
 * load words from a file, a database or an API, replace only that function's
 * body (or point `POOL` at your own array) and the rest of the game is
 * unaffected. See server/game/drawingRounds.js for the only caller.
 */

const POOL = [
  'lottdokumentasjon',
  'sykkelbod',
  'rekkverk',
  'teamleder',
  'sjef',
  'site director',
  'kantine',
  'Resepsjonist',
  'fishing rod',
  'ghost',
  'guitar',
  'hamburger',
  'helicopter',
  'ice cream',
  'jellyfish',
  'kite',
  'lighthouse',
  'mailbox',
  'mountain',
  'octopus',
  'pancakes',
  'penguin',
  'pirate ship',
  'pizza slice',
  'rainbow',
  'robot',
  'rocket',
  'sandcastle',
  'scarecrow',
  'snowman',
  'submarine',
  'sunflower',
  'teapot',
  'toothbrush',
  'traffic light',
  'treehouse',
  'umbrella',
  'volcano',
  'windmill',
];

/**
 * Draw `count` words, without repeats where possible.
 * If more words are requested than the pool holds, words start repeating.
 *
 * @param {number} count
 * @returns {string[]}
 */
function drawWords(count) {
  const picked = [];
  let bag = [];
  for (let i = 0; i < count; i += 1) {
    if (bag.length === 0) bag = shuffle(POOL.slice());
    picked.push(bag.pop());
  }
  return picked;
}

/** Fisher-Yates, in place. */
function shuffle(array) {
  for (let i = array.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [array[i], array[j]] = [array[j], array[i]];
  }
  return array;
}

module.exports = { POOL, drawWords, shuffle };
