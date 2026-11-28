/**
 * server/game/steal.js
 * -----------------------------------------------------------------------------
 * Pure rules for the "steal" feature. No mutation, no timers, no sockets --
 * server/state/gameState.js drives the STEAL phase and calls these to decide
 * who may steal and from whom. The point maths lives in scoring.js
 * (stealAmountFor / clampSteal), alongside every other "how many points" rule.
 *
 * THE RULE
 *   On a question with `stealEnabled`, the FIRST player to submit a correct
 *   answer wins the question. "First" is decided by the server: the server-side
 *   `submittedAt` of the answer that was graded, with the server's arrival
 *   sequence number (`seq`) as a tiebreak for answers in the same millisecond.
 *   Client clocks are never consulted, so there are no ties.
 *
 *   Players may change their answer until the question locks; only the answer
 *   that was actually graded counts, so its timestamp is the one that matters.
 *   Changing to the right answer late means locking in late.
 */

const roomModel = require('../state/room');

/**
 * Is the steal feature on for this question? Strict `=== true` so questions
 * created before the field existed (or loaded from older stored data) default
 * to off.
 */
function isStealEnabled(question) {
  return Boolean(question) && question.stealEnabled === true;
}

/**
 * The player who locked in a correct answer first, or null if nobody did.
 * Players who have since been removed from the room are skipped.
 *
 * @param {object} room
 * @param {object} question an auto-graded question that has been graded
 * @returns {string|null} player id
 */
function findWinnerId(room, question) {
  let best = null;
  for (const [playerId, answer] of Object.entries(question.answers || {})) {
    if (answer.correct !== true) continue;
    if (!room.players[playerId]) continue;
    if (!best || isEarlier(answer, best.answer)) best = { playerId, answer };
  }
  return best ? best.playerId : null;
}

function isEarlier(a, b) {
  if (a.submittedAt !== b.submittedAt) return a.submittedAt < b.submittedAt;
  return (a.seq || 0) < (b.seq || 0);
}

/**
 * Players the winner may steal from right now: everyone else who is still in
 * the room, currently connected, and has at least one point to take.
 * (Stealing from a 0-point player would always take nothing, so such players
 * are not offered as targets.)
 *
 * @param {object} room
 * @param {string} winnerId
 * @returns {object[]} players, in join order
 */
function eligibleTargets(room, winnerId) {
  return roomModel
    .playerList(room)
    .filter((p) => p.id !== winnerId && p.connected && p.score > 0);
}

module.exports = { isStealEnabled, findWinnerId, eligibleTargets };
