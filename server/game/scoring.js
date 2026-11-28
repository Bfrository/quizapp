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
 * Points for a host-graded 4x4 grid: correct cells x the question's
 * `pointsPerCell`, unless the host typed an explicit total (`override`).
 *
 * @param {object} args
 * @param {object} args.question
 * @param {boolean[]} args.marks    per-cell verdicts, true = correct
 * @param {number|null} [args.override] host's total, replaces the count
 * @returns {number}
 */
function scoreGrid({ question, marks, override }) {
  if (Number.isFinite(override)) return Math.max(0, Math.round(override));
  const correct = (marks || []).filter(Boolean).length;
  return correct * (Number(question.pointsPerCell) || 0);
}

/**
 * A question's BASE point value: what a correct answer is worth before any
 * speed/streak bonus. v1 has one flat value for every question; if questions
 * ever get their own `points` field, this is the place to read it.
 *
 * @param {object} question
 * @returns {number}
 */
function basePointsFor(question) {
  return config.POINTS_PER_CORRECT_ANSWER;
}

/**
 * The most a steal on this question can take: half the base value, rounded
 * to the nearest integer with halves going UP (25 -> 12.5 -> 13).
 * Deliberately based on the base value, not on what the winner actually
 * earned, so a future speed bonus doesn't change steal sizes.
 *
 * @param {object} question
 * @returns {number} a non-negative integer
 */
function stealAmountFor(question) {
  const base = Math.max(0, Number(basePointsFor(question)) || 0);
  // Math.round already rounds .5 towards +Infinity, which for non-negative
  // values is exactly "halves up".
  return Math.round(base / 2);
}

/**
 * What a steal actually takes: never more than the target has, never negative.
 * The winner gains exactly this amount, so the total number of points in the
 * game is conserved.
 *
 * @param {number} amount      the intended steal (stealAmountFor)
 * @param {number} targetScore the target's score at the moment of the steal
 * @returns {number}
 */
function clampSteal(amount, targetScore) {
  return Math.max(0, Math.min(Number(amount) || 0, Number(targetScore) || 0));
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

module.exports = {
  scoreAnswer,
  scoreManualGrade,
  scoreGrid,
  basePointsFor,
  stealAmountFor,
  clampSteal,
  rankPlayers,
};
