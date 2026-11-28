/**
 * test/adjustScore.test.js
 * -----------------------------------------------------------------------------
 * The host's manual points changes (gameState.adjustScore).
 */

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const gameState = require('../server/state/gameState');
const sync = require('../server/sockets/sync');
const PHASES = require('../shared/gamePhases');
const { LIMITS } = require('../shared/text');
const { validateQuestionDraft, QUESTION_TYPES } = require('../shared/questionTypes');

let room;

function setup() {
  room = gameState.createRoom({ hostClientId: 'host' }).room;
  gameState.addPlayer(room, { playerId: 'a', name: 'A' });
  gameState.addPlayer(room, { playerId: 'b', name: 'B' });
}

/** One question where only `correctIds` answer right, back in the lobby after. */
function playRound(correctIds, { stealEnabled = false, stealFrom } = {}) {
  const draft = validateQuestionDraft({
    type: QUESTION_TYPES.SINGLE_ANSWER,
    prompt: 'Q',
    correctAnswer: 'yes',
    timeLimitSeconds: 30,
    stealEnabled,
  }).question;
  const { question } = gameState.startQuestion(room, draft);
  for (const id of ['a', 'b']) {
    gameState.submitAnswer(room, id, {
      questionId: question.id,
      value: correctIds.includes(id) ? 'yes' : 'no',
    });
  }
  gameState.lockQuestion(room);
  if (room.phase === PHASES.STEAL) {
    gameState.submitStealChoice(room, question.steal.winnerId, {
      questionId: question.id,
      targetId: stealFrom || null,
    });
  }
  gameState.nextQuestion(room);
}

const adjust = (playerId, amount) => gameState.adjustScore(room, { playerId, amount });
const scores = () => [room.players.a.score, room.players.b.score];

afterEach(() => {
  if (room) gameState.closeRoom(room.code);
  room = null;
});

test('+50 / -50 / custom amounts change the score', () => {
  setup();
  assert.equal(adjust('a', 50).ok, true);
  assert.equal(adjust('a', 50).ok, true);
  assert.equal(adjust('a', -50).ok, true);
  assert.equal(adjust('b', 125).ok, true);
  assert.deepEqual(scores(), [50, 125]);
});

test('works before the first question and between questions', () => {
  setup();
  adjust('b', 30);
  playRound(['a']);
  adjust('a', 50);
  assert.deepEqual(scores(), [150, 30]);
});

test('a score never goes below 0', () => {
  setup();
  adjust('a', 20);
  assert.equal(adjust('a', -50).score, 0);
  assert.deepEqual(scores(), [0, 0]);
  // ...and the floor is applied at that moment: a later +50 gives 50, not 20.
  adjust('a', 50);
  assert.equal(room.players.a.score, 50);
});

test('adjustments survive recomputing (scores are derived, not incremented)', () => {
  setup();
  adjust('a', 50);
  playRound(['a', 'b']);
  adjust('b', -30);
  gameState.recomputeScores(room);
  gameState.recomputeScores(room);
  assert.deepEqual(scores(), [150, 70]);
  gameState.endQuiz(room);
  assert.deepEqual(scores(), [150, 70]);
});

test('an adjustment counts at the moment it was made (e.g. for a later steal)', () => {
  setup();
  playRound(['a', 'b']); // 100 / 100
  adjust('b', -80); // b: 20
  // a wins the next question and steals from b: only b's 20 can be taken.
  playRound(['a'], { stealEnabled: true, stealFrom: 'b' });
  assert.deepEqual(scores(), [220, 0]);
  gameState.recomputeScores(room);
  assert.deepEqual(scores(), [220, 0], 'replay gives the same result');
});

test('only in the lobby', () => {
  setup();
  const draft = validateQuestionDraft({
    type: QUESTION_TYPES.SINGLE_ANSWER,
    prompt: 'Q',
    correctAnswer: 'yes',
    timeLimitSeconds: 30,
  }).question;
  gameState.startQuestion(room, draft);
  assert.equal(adjust('a', 50).error.code, 'bad_phase');
  gameState.lockQuestion(room);
  assert.equal(adjust('a', 50).error.code, 'bad_phase', 'not on the results screen either');
});

test('invalid requests are refused', () => {
  setup();
  for (const amount of [0, 1.5, 'fifty', null, NaN, LIMITS.SCORE_ADJUST_MAX + 1]) {
    assert.equal(adjust('a', amount).error.code, 'bad_amount', String(amount));
  }
  assert.equal(adjust('ghost', 50).error.code, 'no_player');
  assert.deepEqual(scores(), [0, 0]);
  assert.equal(adjust('a', '50').ok, true, 'numeric strings are fine');
});

test('the player is told about their own latest change only', () => {
  setup();
  assert.equal(sync.playerSnapshot(room, 'a').lastAdjustment, null);
  adjust('a', 50);
  adjust('b', -10);
  adjust('a', -20);
  const forA = sync.playerSnapshot(room, 'a').lastAdjustment;
  const forB = sync.playerSnapshot(room, 'b').lastAdjustment;
  assert.equal(forA.amount, -20);
  assert.equal(forB.amount, -10);
  assert.notEqual(forA.id, forB.id);
});
