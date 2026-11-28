/**
 * test/gridQuestion.test.js
 * -----------------------------------------------------------------------------
 * "4x4 grid (you grade)" questions: draft validation, answer clean-up, the
 * HOST_REVIEW flow, cell-by-cell grading, overrides, and the snapshot
 * boundary (players never see the host's ticks before the results).
 */

const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const gameState = require('../server/state/gameState');
const sync = require('../server/sockets/sync');
const PHASES = require('../shared/gamePhases');
const { LIMITS } = require('../shared/text');
const { validateQuestionDraft, QUESTION_TYPES } = require('../shared/questionTypes');

const EMPTY = new Array(16).fill('');
const NONE = new Array(16).fill(false);

function gridDraft(extra = {}) {
  return validateQuestionDraft({
    type: QUESTION_TYPES.GRID,
    prompt: 'Name a capital, river, animal and food for each letter',
    timeLimitSeconds: 60,
    ...extra,
  });
}

/** A 16-cell answer from a sparse { index: text } map. */
function cells(map) {
  const out = EMPTY.slice();
  for (const [i, text] of Object.entries(map)) out[Number(i)] = text;
  return out;
}

function marks(...indexes) {
  const out = NONE.slice();
  for (const i of indexes) out[i] = true;
  return out;
}

describe('host draft', () => {
  test('labels are optional; all-blank means no labels', () => {
    const plain = gridDraft();
    assert.equal(plain.ok, true);
    assert.deepEqual(plain.question.columnLabels, []);
    assert.deepEqual(plain.question.rowLabels, []);
    assert.equal(plain.question.pointsPerCell, LIMITS.GRID_POINTS_PER_CELL_DEFAULT);

    const blank = gridDraft({ columnLabels: ['', ' ', '', ''] });
    assert.deepEqual(blank.question.columnLabels, []);
  });

  test('labels are kept, trimmed and padded to 4', () => {
    const v = gridDraft({ columnLabels: [' Capital ', 'River'], rowLabels: ['A', 'B', 'C', 'D'] });
    assert.deepEqual(v.question.columnLabels, ['Capital', 'River', '', '']);
    assert.deepEqual(v.question.rowLabels, ['A', 'B', 'C', 'D']);
  });

  test('points per cell must be a whole number in range', () => {
    assert.equal(gridDraft({ pointsPerCell: '50' }).question.pointsPerCell, 50);
    assert.equal(gridDraft({ pointsPerCell: 0 }).question.pointsPerCell, 0);
    for (const bad of [-1, 2.5, 'lots', LIMITS.GRID_POINTS_PER_CELL_MAX + 1]) {
      assert.equal(gridDraft({ pointsPerCell: bad }).ok, false, String(bad));
    }
  });

  test('no answer key is required, and steal is never enabled', () => {
    const v = gridDraft({ stealEnabled: true });
    assert.equal(v.ok, true);
    assert.equal(v.question.stealEnabled, false);
  });
});

describe('a grid round', () => {
  let room;
  let question;

  function setup(draftExtra) {
    room = gameState.createRoom({ hostClientId: 'host' }).room;
    for (const id of ['a', 'b', 'c']) gameState.addPlayer(room, { playerId: id, name: id.toUpperCase() });
    question = gameState.startQuestion(room, gridDraft(draftExtra).question).question;
  }
  const submit = (id, value) => gameState.submitAnswer(room, id, { questionId: question.id, value });
  const grade = (playerId, m, points) => gameState.gradeGrid(room, { playerId, marks: m, points });

  afterEach(() => {
    if (room) gameState.closeRoom(room.code);
    room = null;
  });

  test('answers are cleaned to exactly 16 trimmed cells', () => {
    setup();
    submit('a', ['  Oslo ', 'Nile', 42, null, 'x'.repeat(200)]);
    const value = room.questions[0].answers.a.value;
    assert.equal(value.length, 16);
    assert.deepEqual(value.slice(0, 4), ['Oslo', 'Nile', '42', '']);
    assert.equal(value[4].length, LIMITS.GRID_CELL_MAX);
    assert.equal(value[15], '');
  });

  test('locking goes to the host review, everyone on 0 until graded', () => {
    setup();
    submit('a', cells({ 0: 'Oslo', 1: 'Nile' }));
    gameState.lockQuestion(room);
    assert.equal(room.phase, PHASES.HOST_REVIEW);
    assert.deepEqual(room.questions[0].answers.a.marks, NONE);
    assert.equal(room.players.a.score, 0);
  });

  test('nobody filled anything in -> straight to results', () => {
    setup();
    gameState.lockQuestion(room);
    assert.equal(room.phase, PHASES.QUESTION_RESULTS);
  });

  test('ticked cells x points per cell, live while grading', () => {
    setup({ pointsPerCell: 25 });
    submit('a', cells({ 0: 'Oslo', 1: 'Nile', 2: 'Lion', 5: 'Pizza' }));
    submit('b', cells({ 0: 'Bergen' }));
    gameState.lockQuestion(room);

    assert.equal(grade('a', marks(0, 1, 5)).pointsAwarded, 75);
    assert.equal(grade('b', marks()).ok, true);
    assert.deepEqual([room.players.a.score, room.players.b.score], [75, 0]);

    // Changing your mind recomputes instead of adding up.
    grade('a', marks(0));
    assert.equal(room.players.a.score, 25);
  });

  test('an empty cell can never be marked correct', () => {
    setup();
    submit('a', cells({ 0: 'Oslo' }));
    gameState.lockQuestion(room);
    grade('a', marks(0, 1, 2, 3));
    assert.deepEqual(room.questions[0].answers.a.marks, marks(0));
    assert.equal(room.players.a.score, 25);
  });

  test('a total override replaces the count; null clears it', () => {
    setup({ pointsPerCell: 25 });
    submit('a', cells({ 0: 'Oslo', 1: 'Nile' }));
    gameState.lockQuestion(room);
    grade('a', marks(0, 1));
    assert.equal(grade('a', marks(0, 1), 200).pointsAwarded, 200);
    // marks-only update keeps the override
    assert.equal(grade('a', marks(0)).pointsAwarded, 200);
    assert.equal(grade('a', marks(0), null).pointsAwarded, 25, 'cleared -> back to the count');
  });

  test('bad grading requests are refused', () => {
    setup();
    submit('a', cells({ 0: 'Oslo' }));
    assert.equal(grade('a', marks(0)).error.code, 'bad_phase', 'not before the review');
    gameState.lockQuestion(room);
    assert.equal(grade('c', marks()).error.code, 'no_answer', 'c never answered');
    assert.equal(grade('a', [true]).error.code, 'bad_marks');
    assert.equal(grade('a', 'all').error.code, 'bad_marks');
    assert.equal(grade('a', marks(0), -5).error.code, 'bad_points');
    assert.equal(grade('a', marks(0), 2.5).error.code, 'bad_points');
  });

  test('reveal shows results; regrading afterwards still works', () => {
    setup({ pointsPerCell: 10 });
    submit('a', cells({ 0: 'Oslo', 1: 'Nile' }));
    submit('b', cells({ 0: 'Rome' }));
    gameState.lockQuestion(room);
    grade('a', marks(0, 1));
    gameState.revealResults(room);
    assert.equal(room.phase, PHASES.QUESTION_RESULTS);
    assert.equal(room.questions[0].answers.b.correct, false, 'ungraded = not correct');

    grade('b', marks(0));
    assert.deepEqual([room.players.a.score, room.players.b.score], [20, 10]);
    gameState.recomputeScores(room);
    assert.deepEqual([room.players.a.score, room.players.b.score], [20, 10]);
  });

  test('players never see the host\'s ticks before the results', () => {
    setup({ columnLabels: ['Capital', 'River', 'Animal', 'Food'] });
    submit('a', cells({ 0: 'Oslo' }));
    gameState.lockQuestion(room);
    grade('a', marks(0));

    const during = sync.playerSnapshot(room, 'a');
    assert.equal(during.result, null);
    assert.equal(JSON.stringify(during).includes('"marks"'), false, 'no marks in the snapshot');
    assert.deepEqual(during.question.grid.columnLabels, ['Capital', 'River', 'Animal', 'Food']);

    const host = sync.hostSnapshot(room);
    assert.equal(host.live.gridReviews.length, 1);
    assert.equal(host.live.gridReviews[0].correctCount, 1);

    gameState.revealResults(room);
    const after = sync.playerSnapshot(room, 'a').result;
    assert.equal(after.kind, 'grid');
    assert.equal(after.correctCount, 1);
    assert.deepEqual(after.marks, marks(0));
    assert.equal(after.pointsAwarded, 25);
  });
});
