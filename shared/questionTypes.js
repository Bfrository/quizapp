/**
 * shared/questionTypes.js
 * -----------------------------------------------------------------------------
 * THE question type registry. This is the single place that describes what
 * question types exist and what a valid "draft" (the payload the host sends to
 * create a question) looks like for each one.
 *
 * >>> ADDING A NEW QUESTION TYPE <<<
 * See the "How to add a new question type" section of the README. In short:
 *   1. add an id to QUESTION_TYPES below
 *   2. add a definition to QUESTION_TYPE_DEFS (label, flags, validateDraft)
 *   3. add a grader in server/game/grading.js
 *   4. add host-builder + player-answer UI in public/js/host.js / player.js
 *
 * Browser global: window.Quiz.QUESTION_TYPES / window.Quiz.QUESTION_TYPE_DEFS
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./text.js'));
  } else {
    root.Quiz = root.Quiz || {};
    const exported = factory(root.Quiz.TEXT);
    root.Quiz.QUESTION_TYPES = exported.QUESTION_TYPES;
    root.Quiz.QUESTION_TYPE_DEFS = exported.QUESTION_TYPE_DEFS;
    root.Quiz.validateQuestionDraft = exported.validateQuestionDraft;
    root.Quiz.listQuestionTypes = exported.listQuestionTypes;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function (TEXT) {
  const { LIMITS, cleanText, parseNumberOrRange } = TEXT;

  const QUESTION_TYPES = {
    SINGLE_ANSWER: 'single_answer',
    MULTI_SELECT: 'multi_select',
    NUMBER: 'number',
    GRID: 'grid',
    DRAWING: 'drawing',
  };

  /**
   * Each definition:
   *   id            - the wire value
   *   label         - shown in the host UI
   *   description   - shown in the host UI
   *   autoGraded    - true  => server grades answers the moment the question locks
   *                   false => host grades manually during the HOST_REVIEW phase
   *   hasGuessPhase - true  => after answering there is a second "guess someone
   *                            else's submission" phase (drawing questions)
   *   answerKind    - hint for the player UI renderer:
   *                   'text' | 'options' | 'canvas'
   *   supportsSteal - true  => the host may set `stealEnabled` on this type:
   *                            the first correct answerer gets a STEAL phase.
   *                            Requires a well-defined "first correct" moment,
   *                            so only auto-graded types support it.
   *   validateDraft(draft) -> { errors: string[], data: object }
   *                   `data` holds the type-specific fields that get copied onto
   *                   the created question. Runs on BOTH client and server.
   */
  const QUESTION_TYPE_DEFS = {
    [QUESTION_TYPES.SINGLE_ANSWER]: {
      id: QUESTION_TYPES.SINGLE_ANSWER,
      label: 'Single answer',
      description:
        'You type the correct answer. Players type their answer; matching is case-insensitive.',
      autoGraded: true,
      hasGuessPhase: false,
      answerKind: 'text',
      supportsSteal: true,
      validateDraft(draft) {
        const errors = [];
        const correctAnswer = cleanText(draft.correctAnswer, LIMITS.ANSWER_MAX);
        if (!correctAnswer) errors.push('Enter the correct answer.');
        // acceptedAnswers lets you allow synonyms later; kept as a first-class
        // field so alternate spellings are easy to add without a schema change.
        const acceptedAnswers = Array.isArray(draft.acceptedAnswers)
          ? draft.acceptedAnswers
              .map((a) => cleanText(a, LIMITS.ANSWER_MAX))
              .filter(Boolean)
          : [];
        return { errors, data: { correctAnswer, acceptedAnswers } };
      },
    },

    [QUESTION_TYPES.MULTI_SELECT]: {
      id: QUESTION_TYPES.MULTI_SELECT,
      label: 'Options (one or more correct)',
      description:
        'You provide answer options and mark one or more as correct. Players pick from the options.',
      autoGraded: true,
      hasGuessPhase: false,
      answerKind: 'options',
      supportsSteal: true,
      validateDraft(draft) {
        const errors = [];
        const rawOptions = Array.isArray(draft.options) ? draft.options : [];
        const options = rawOptions
          .map((opt, i) => ({
            id: `o${i + 1}`,
            text: cleanText(opt && opt.text, LIMITS.OPTION_TEXT_MAX),
            correct: Boolean(opt && opt.correct),
          }))
          .filter((opt) => opt.text.length > 0);

        if (options.length < LIMITS.OPTIONS_MIN) {
          errors.push(`Add at least ${LIMITS.OPTIONS_MIN} options.`);
        }
        if (options.length > LIMITS.OPTIONS_MAX) {
          errors.push(`No more than ${LIMITS.OPTIONS_MAX} options.`);
        }
        const correctCount = options.filter((o) => o.correct).length;
        if (correctCount === 0) errors.push('Mark at least one option as correct.');

        return {
          errors,
          data: {
            options,
            // Derived, not host-configured: if several options are correct the
            // player UI must allow multiple selections.
            allowMultiple: correctCount > 1,
          },
        };
      },
    },

    [QUESTION_TYPES.NUMBER]: {
      id: QUESTION_TYPES.NUMBER,
      label: 'Number (exact or range)',
      description:
        'Players type a number. The correct answer is one number (42) or a range (70-90): every number from the lowest to the highest counts, both ends included.',
      autoGraded: true,
      hasGuessPhase: false,
      answerKind: 'number',
      supportsSteal: true,
      validateDraft(draft) {
        const errors = [];
        const correctAnswer = cleanText(draft.correctAnswer, LIMITS.ANSWER_MAX);
        const range = parseNumberOrRange(correctAnswer);
        if (!correctAnswer) {
          errors.push('Enter the correct number or range.');
        } else if (!range) {
          errors.push('Write one number (like 42) or a range (like 70-90).');
        }
        return {
          errors,
          data: range
            ? {
                // min/max are what grading uses (server/game/grading.js); the
                // host's own text is kept to match their decimal style when
                // the answer is revealed.
                correctAnswer,
                min: range.min,
                max: range.max,
              }
            : { correctAnswer },
        };
      },
    },

    [QUESTION_TYPES.GRID]: {
      id: QUESTION_TYPES.GRID,
      label: '4×4 grid (you grade)',
      description:
        'Players fill a 4×4 grid with text answers. There is no answer key: on the review screen you tick each correct cell, and players get points per correct cell.',
      autoGraded: false, // -> HOST_REVIEW, graded cell by cell by the host
      hasGuessPhase: false,
      answerKind: 'grid',
      supportsSteal: false, // no single "first correct answer" to reward
      validateDraft(draft) {
        const errors = [];
        const size = LIMITS.GRID_SIZE;
        const labels = (list) => {
          const raw = Array.isArray(list) ? list : [];
          const cleaned = [];
          for (let i = 0; i < size; i += 1) cleaned.push(cleanText(raw[i], LIMITS.GRID_LABEL_MAX));
          // All blank = no labels at all (a plain numbered grid).
          return cleaned.some(Boolean) ? cleaned : [];
        };

        const rawPoints = draft.pointsPerCell;
        const pointsPerCell =
          rawPoints == null || rawPoints === ''
            ? LIMITS.GRID_POINTS_PER_CELL_DEFAULT
            : Number(rawPoints);
        if (
          !Number.isInteger(pointsPerCell) ||
          pointsPerCell < 0 ||
          pointsPerCell > LIMITS.GRID_POINTS_PER_CELL_MAX
        ) {
          errors.push(`Points per correct cell must be a whole number from 0 to ${LIMITS.GRID_POINTS_PER_CELL_MAX}.`);
        }

        return {
          errors,
          data: {
            columnLabels: labels(draft.columnLabels),
            rowLabels: labels(draft.rowLabels),
            pointsPerCell,
          },
        };
      },
    },

    [QUESTION_TYPES.DRAWING]: {
      id: QUESTION_TYPES.DRAWING,
      label: 'Drawing + guess',
      description:
        'Every player gets a secret word to draw. Drawings are then shuffled and each player guesses what someone else drew. You grade the guesses by hand.',
      autoGraded: false,
      hasGuessPhase: true,
      answerKind: 'canvas',
      supportsSteal: false,
      validateDraft(draft) {
        const errors = [];
        const guessTimeLimitSeconds = clampTime(
          draft.guessTimeLimitSeconds,
          draft.timeLimitSeconds
        );
        if (guessTimeLimitSeconds == null) {
          errors.push(
            `Guessing time must be between ${LIMITS.TIME_LIMIT_MIN_SECONDS} and ${LIMITS.TIME_LIMIT_MAX_SECONDS} seconds.`
          );
        }
        return { errors, data: { guessTimeLimitSeconds } };
      },
    },
  };

  function clampTime(value, fallback) {
    const n = Number(value != null && value !== '' ? value : fallback);
    if (!Number.isFinite(n)) return null;
    const rounded = Math.round(n);
    if (
      rounded < LIMITS.TIME_LIMIT_MIN_SECONDS ||
      rounded > LIMITS.TIME_LIMIT_MAX_SECONDS
    ) {
      return null;
    }
    return rounded;
  }

  /**
   * Validate a question draft coming from the host UI.
   * @returns {{ ok: boolean, errors: string[], question?: object }}
   *   `question` contains only sanitised, type-checked fields and is safe to
   *   store on the room (the server adds id/index/timing itself).
   */
  function validateQuestionDraft(draft) {
    const errors = [];
    const input = draft && typeof draft === 'object' ? draft : {};

    const def = QUESTION_TYPE_DEFS[input.type];
    if (!def) {
      return { ok: false, errors: ['Unknown question type.'] };
    }

    const prompt = cleanText(input.prompt, LIMITS.PROMPT_MAX);
    // Drawing questions don't strictly need a prompt (the word is the prompt),
    // every other type does.
    if (!prompt && def.id !== QUESTION_TYPES.DRAWING) {
      errors.push('Enter the question text.');
    }

    const timeLimitSeconds = clampTime(input.timeLimitSeconds, null);
    if (timeLimitSeconds == null) {
      errors.push(
        `Timer must be between ${LIMITS.TIME_LIMIT_MIN_SECONDS} and ${LIMITS.TIME_LIMIT_MAX_SECONDS} seconds.`
      );
    }

    const { errors: typeErrors, data } = def.validateDraft(input);
    errors.push(...typeErrors);

    if (errors.length) return { ok: false, errors };

    // Strictly opt-in: anything but a literal `true` (missing, "true", 1, ...)
    // means off, so old clients and old drafts keep the pre-steal behaviour.
    // Types that cannot support it silently ignore the flag.
    const stealEnabled = Boolean(def.supportsSteal) && input.stealEnabled === true;

    return {
      ok: true,
      errors: [],
      question: Object.assign(
        { type: def.id, prompt, timeLimitSeconds, stealEnabled },
        data
      ),
    };
  }

  /** Ordered list for rendering a type picker. */
  function listQuestionTypes() {
    return Object.values(QUESTION_TYPE_DEFS).map((def) => ({
      id: def.id,
      label: def.label,
      description: def.description,
      supportsSteal: Boolean(def.supportsSteal),
    }));
  }

  return {
    QUESTION_TYPES,
    QUESTION_TYPE_DEFS,
    validateQuestionDraft,
    listQuestionTypes,
  };
});
