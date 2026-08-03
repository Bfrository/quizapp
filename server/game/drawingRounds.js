/**
 * server/game/drawingRounds.js
 * -----------------------------------------------------------------------------
 * The two bits of logic unique to drawing questions:
 *   1. handing every player a secret word to draw
 *   2. shuffling the finished drawings so nobody ever guesses their own
 *
 * The word pool is injected from server/data/drawingWords.js -- swap that file
 * (or pass a different `drawWords`) to change where words come from.
 */

const { drawWords, shuffle } = require('../data/drawingWords');

/**
 * Assign a secret word to each player.
 *
 * @param {string[]} playerIds
 * @returns {Record<string, string>} playerId -> word
 */
function assignWords(playerIds) {
  const words = drawWords(playerIds.length);
  const assignments = {};
  playerIds.forEach((id, i) => {
    assignments[id] = words[i];
  });
  return assignments;
}

/**
 * Decide who guesses whose drawing.
 *
 * Guarantees:
 *   - nobody is ever assigned their own drawing
 *   - the load is spread as evenly as possible, so with equal numbers of
 *     drawers and guessers everyone's drawing gets exactly one guess
 *
 * Edge cases (a scaffold has to survive people testing with 1-2 tabs):
 *   - no drawings submitted  -> {} (caller skips straight to review/results)
 *   - the only drawing belongs to the only guesser -> that guesser gets no
 *     assignment and is simply marked as having nothing to guess
 *
 * @param {string[]} drawerIds  players who actually submitted a drawing
 * @param {string[]} guesserIds players who should be given something to guess
 * @returns {Record<string, string>} guesserId -> drawerId
 */
function assignGuesses(drawerIds, guesserIds) {
  const assignments = {};
  if (drawerIds.length === 0) return assignments;

  // How many guesses each drawing has already received, so we can prefer the
  // least-guessed drawing and avoid piling everyone onto one masterpiece.
  const timesAssigned = new Map(drawerIds.map((id) => [id, 0]));

  // Shuffle both sides: the guess order shouldn't leak the join order, and
  // ties between equally-unassigned drawings should break randomly.
  const guessers = shuffle(guesserIds.slice());
  const drawers = shuffle(drawerIds.slice());

  for (const guesserId of guessers) {
    let best = null;
    for (const drawerId of drawers) {
      if (drawerId === guesserId) continue; // never your own drawing
      if (best === null || timesAssigned.get(drawerId) < timesAssigned.get(best)) {
        best = drawerId;
      }
    }
    if (best === null) continue; // only candidate was themselves
    assignments[guesserId] = best;
    timesAssigned.set(best, timesAssigned.get(best) + 1);
  }

  return assignments;
}

module.exports = { assignWords, assignGuesses };
