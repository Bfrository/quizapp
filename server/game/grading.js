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
const { normalizeAnswer } = require('../../shared/text');

const GRADERS = {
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
    default:
      return '';
  }
}

module.exports = { gradeAnswer, describeCorrectAnswer, GRADERS };
