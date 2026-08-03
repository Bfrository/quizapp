/**
 * server/game/scoring.js
 * -----------------------------------------------------------------------------
 * THE ONLY place that decides how many points an answer is worth.
 *
 * v1 is a flat value per correct answer (config.POINTS_PER_CORRECT_ANSWER).
 * Everything a smarter scheme could need is already passed in, so switching to
 * time-based or weighted scoring is a change to this file alone:
 *
 *   // speed bonus: full points at t=0, half points at the buzzer
 *   const elapsed = answer.submittedAt - question.startedAt;
 *   const window  = question.timeLimitSeconds * 1000;
 *   const factor  = 1 - 0.5 * Math.min(1, elapsed / window);
 *   return Math.round(config.POINTS_PER_CORRECT_ANSWER * factor);
 *
 *   // streak bonus: player.streak is maintained by gameState
 *   return base + 25 * Math.min(player.streak, 4);
 */

const config = require('../config');

/**
 * Points for an auto-graded answer.
 *
 * @param {object}  args
 * @param {object}  args.question  the question being graded
 * @param {object}  args.answer    { value, submittedAt }
 * @param {boolean} args.isCorrect verdict from server/game/grading.js
 * @param {object}  args.player    the answering player (name, score, ...)
 * @param {object}  args.room      the whole room, for context
 * @returns {number} points to add to the player's score (never negative)
 */
function scoreAnswer({ question, answer, isCorrect, player, room }) {
  if (!isCorrect) return 0;
  return config.POINTS_PER_CORRECT_ANSWER;
}

/**
 * Points for a host-graded answer (drawing guesses).
 * The host may pass an explicit `points` override in the grade payload; if they
 * don't, correct guesses are worth the same as any other correct answer.
 *
 * @param {object} args
 * @param {object} args.question
 * @param {{correct: boolean, points?: number}} args.grade
 * @returns {number}
 */
function scoreManualGrade({ question, grade }) {
  if (!grade || !grade.correct) return 0;
  if (Number.isFinite(grade.points)) return Math.max(0, Math.round(grade.points));
  return config.POINTS_PER_CORRECT_ANSWER;
}

/**
 * Rank players highest score first. Ties are broken alphabetically by name so
 * the leaderboard is stable between renders rather than jittering.
 *
 * @param {Array<{id: string, name: string, score: number}>} players
 * @returns {Array<object>} same objects plus `rank` (1-based, shared on ties)
 */
function rankPlayers(players) {
  const sorted = players
    .slice()
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));

  let lastScore = null;
  let lastRank = 0;
  return sorted.map((player, index) => {
    const rank = player.score === lastScore ? lastRank : index + 1;
    lastScore = player.score;
    lastRank = rank;
    return Object.assign({}, player, { rank });
  });
}

module.exports = { scoreAnswer, scoreManualGrade, rankPlayers };
