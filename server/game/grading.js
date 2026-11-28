/**
 * server/game/grading.js
 * -----------------------------------------------------------------------------
 * Decides whether a submitted answer is correct, per question type.
 *
 * One entry per question type, keyed by the ids in shared/questionTypes.js.
 * A grader returns:
 *   true  -> correct
 *   false -> incorrect
 *   null  -> cannot be decided automatically; the host grades it by hand
 *            during the HOST_REVIEW phase (drawing questions)
 *
 * >>> ADDING A NEW QUESTION TYPE: add its grader to `GRADERS` below. <<<
 */

const { QUESTION_TYPES } = require('../../shared/questionTypes');
const { normalizeAnswer, parseNumber, formatNumberRange } = require('../../shared/text');

const GRADERS = {
  /**
   * A number, correct if it falls inside the host's inclusive range
   * [min, max] (a single number is a range with min === max). "80", " 80 ",
   * "80,0" and "80.0" are all the same answer; anything that isn't a number
   * is simply wrong.
   */
  [QUESTION_TYPES.NUMBER](question, value) {
    const n = parseNumber(value);
    if (n === null) return false;
    if (!Number.isFinite(question.min) || !Number.isFinite(question.max)) return false;
    return n >= question.min && n <= question.max;
  },

  /**
   * Free text, matched case-insensitively (and whitespace-insensitively) against
   * the host's answer plus any configured alternate spellings.
   */
  [QUESTION_TYPES.SINGLE_ANSWER](question, value) {
    const submitted = normalizeAnswer(value);
    if (!submitted) return false;
    const accepted = [question.correctAnswer, ...(question.acceptedAnswers || [])]
      .map(normalizeAnswer)
      .filter(Boolean);
    return accepted.includes(submitted);
  },

  /**
   * Option ids. Correct only when the player's selection is exactly the set of
   * options the host marked correct -- no partial credit in v1 (partial credit
   * would live here plus a tweak in scoring.js).
   */
  [QUESTION_TYPES.MULTI_SELECT](question, value) {
    const validIds = new Set((question.options || []).map((o) => o.id));
    const selected = new Set(
      (Array.isArray(value) ? value : [value])
        .map((id) => String(id))
        .filter((id) => validIds.has(id))
    );
    const correctIds = new Set(
      (question.options || []).filter((o) => o.correct).map((o) => o.id)
    );
    if (selected.size !== correctIds.size) return false;
    for (const id of correctIds) if (!selected.has(id)) return false;
    return true;
  },

  /** Drawing guesses are always graded by the host. */
  [QUESTION_TYPES.DRAWING]() {
    return null;
  },

  /** Grids have no answer key: the host ticks correct cells in HOST_REVIEW. */
  [QUESTION_TYPES.GRID]() {
    return null;
  },
};

/**
 * @param {object} question
 * @param {*} value raw submitted answer
 * @returns {boolean|null} null => needs manual grading
 */
function gradeAnswer(question, value) {
  const grader = GRADERS[question.type];
  if (!grader) {
    // Unknown type: fail safe by handing it to the host rather than guessing.
    return null;
  }
  return grader(question, value);
}

/**
 * Human-readable "the correct answer was ..." string for the results screen.
 * @param {object} question
 * @returns {string}
 */
function describeCorrectAnswer(question) {
  switch (question.type) {
    case QUESTION_TYPES.SINGLE_ANSWER:
      return question.correctAnswer;
    case QUESTION_TYPES.MULTI_SELECT:
      return (question.options || [])
        .filter((o) => o.correct)
        .map((o) => o.text)
        .join(', ');
    case QUESTION_TYPES.NUMBER:
      // "70–90" for a range, "42" for a single number; decimals written the
      // way the host wrote them ("2,5" stays "2,5").
      return Number.isFinite(question.min) && Number.isFinite(question.max)
        ? formatNumberRange(
            question.min,
            question.max,
            /\d,\d/.test(question.correctAnswer || '')
          )
        : question.correctAnswer || '';
    default:
      return '';
  }
}

module.exports = { gradeAnswer, describeCorrectAnswer, GRADERS };
