/**
 * test/steal.test.js
 * -----------------------------------------------------------------------------
 * Unit tests for the "steal" feature, driving server/state/gameState.js
 * directly (no sockets). Run with `npm test`.
 *
 * Time is mocked (Date + setTimeout) so "who answered first" and the steal
 * timeout are deterministic.
 */

const { test, describe, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');

const config = require('../server/config');
const gameState = require('../server/state/gameState');
const scoring = require('../server/game/scoring');
const stealRules = require('../server/game/steal');
const sync = require('../server/sockets/sync');
const PHASES = require('../shared/gamePhases');
const { validateQuestionDraft, QUESTION_TYPES } = require('../shared/questionTypes');

const DEFAULT_POINTS = config.POINTS_PER_CORRECT_ANSWER;

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

let room;

function setupRoom(playerCount = 3) {
  const created = gameState.createRoom({ hostClientId: 'host' });
  assert.equal(created.ok, true);
  room = created.room;
  for (let i = 1; i <= playerCount; i += 1) {
    assert.equal(gameState.addPlayer(room, { playerId: `p${i}`, name: `P${i}` }).ok, true);
  }
  return room;
}

function ask({ stealEnabled = false, type = QUESTION_TYPES.SINGLE_ANSWER } = {}) {
  const draft =
    type === QUESTION_TYPES.DRAWING
      ? { type, prompt: '', timeLimitSeconds: 30, guessTimeLimitSeconds: 30, stealEnabled }
      : { type, prompt: 'Q?', correctAnswer: 'yes', timeLimitSeconds: 30, stealEnabled };
  const validation = validateQuestionDraft(draft);
  assert.equal(validation.ok, true, validation.errors.join(' '));
  if (room.phase === PHASES.QUESTION_RESULTS) gameState.nextQuestion(room);
  const result = gameState.startQuestion(room, validation.question);
  assert.equal(result.ok, true);
  return result.question;
}

function answer(playerId, value, advanceMs = 10) {
  mock.timers.tick(advanceMs);
  const q = room.questions[room.currentQuestionIndex];
  const result = gameState.submitAnswer(room, playerId, { questionId: q.id, value });
  assert.equal(result.ok, true, JSON.stringify(result.error));
}

/** Everyone answers correctly once, so everybody has points to steal. */
function warmUpRound(points = DEFAULT_POINTS) {
  config.POINTS_PER_CORRECT_ANSWER = points;
  ask({ stealEnabled: false });
  for (const id of room.playerOrder) answer(id, 'yes');
  gameState.lockQuestion(room);
  assert.equal(room.phase, PHASES.QUESTION_RESULTS);
  config.POINTS_PER_CORRECT_ANSWER = DEFAULT_POINTS;
}

function current() {
  return room.questions[room.currentQuestionIndex];
}

function scores() {
  return Object.fromEntries(room.playerOrder.map((id) => [id, room.players[id].score]));
}

function choose(playerId, targetId, questionId = current().id) {
  return gameState.submitStealChoice(room, playerId, { questionId, targetId });
}

beforeEach(() => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
});

afterEach(() => {
  if (room) gameState.closeRoom(room.code);
  room = null;
  config.POINTS_PER_CORRECT_ANSWER = DEFAULT_POINTS;
  mock.timers.reset();
});

// ---------------------------------------------------------------------------
// amount calculation
// ---------------------------------------------------------------------------

describe('steal amount', () => {
  test('is half the base value, halves rounded up', () => {
    const cases = [
      [100, 50],
      [25, 13],
      [101, 51],
      [99, 50],
      [1, 1],
      [0, 0],
    ];
    for (const [base, expected] of cases) {
      config.POINTS_PER_CORRECT_ANSWER = base;
      assert.equal(scoring.stealAmountFor({}), expected, `base ${base}`);
    }
  });

  test('clampSteal never exceeds the target score and never goes negative', () => {
    assert.equal(scoring.clampSteal(50, 200), 50);
    assert.equal(scoring.clampSteal(50, 30), 30);
    assert.equal(scoring.clampSteal(50, 0), 0);
    assert.equal(scoring.clampSteal(50, -10), 0);
  });
});

// ---------------------------------------------------------------------------
// setting + winner selection
// ---------------------------------------------------------------------------

describe('setting', () => {
  test('defaults to off; only a literal true turns it on', () => {
    const base = { type: QUESTION_TYPES.SINGLE_ANSWER, prompt: 'Q', correctAnswer: 'a', timeLimitSeconds: 30 };
    assert.equal(validateQuestionDraft(base).question.stealEnabled, false);
    assert.equal(validateQuestionDraft({ ...base, stealEnabled: 'true' }).question.stealEnabled, false);
    assert.equal(validateQuestionDraft({ ...base, stealEnabled: true }).question.stealEnabled, true);
  });

  test('is ignored for drawing questions', () => {
    const v = validateQuestionDraft({
      type: QUESTION_TYPES.DRAWING,
      timeLimitSeconds: 30,
      guessTimeLimitSeconds: 30,
      stealEnabled: true,
    });
    assert.equal(v.question.stealEnabled, false);
  });

  test('legacy questions without the field are treated as off', () => {
    assert.equal(stealRules.isStealEnabled({}), false);
    assert.equal(stealRules.isStealEnabled({ stealEnabled: undefined }), false);
  });

  test('with the setting off there is no steal phase', () => {
    setupRoom(3);
    warmUpRound();
    ask({ stealEnabled: false });
    answer('p1', 'yes');
    gameState.lockQuestion(room);
    assert.equal(room.phase, PHASES.QUESTION_RESULTS);
    assert.equal(current().steal, null);
    assert.equal(choose('p1', 'p2').error.code, 'bad_phase');
  });
});

describe('winner selection', () => {
  test('the first player to lock in a correct answer wins (server time)', () => {
    setupRoom(3);
    warmUpRound();
    ask({ stealEnabled: true });
    answer('p3', 'nope'); // first, but wrong
    answer('p2', 'yes'); // first correct
    answer('p1', 'yes');
    gameState.lockQuestion(room);
    assert.equal(room.phase, PHASES.STEAL);
    assert.equal(current().steal.winnerId, 'p2');
  });

  test('changing an answer re-times it: the graded answer is what counts', () => {
    setupRoom(3);
    warmUpRound();
    ask({ stealEnabled: true });
    answer('p1', 'yes');
    answer('p2', 'yes');
    answer('p1', 'YES'); // p1 resubmits -> now later than p2
    gameState.lockQuestion(room);
    assert.equal(current().steal.winnerId, 'p2');
  });

  test('same-millisecond answers are ordered by server arrival', () => {
    setupRoom(3);
    warmUpRound();
    ask({ stealEnabled: true });
    answer('p3', 'yes', 0);
    answer('p1', 'yes', 0);
    gameState.lockQuestion(room);
    assert.equal(current().steal.winnerId, 'p3');
  });

  test('nobody correct -> no steal phase', () => {
    setupRoom(3);
    warmUpRound();
    ask({ stealEnabled: true });
    answer('p1', 'no');
    gameState.lockQuestion(room);
    assert.equal(room.phase, PHASES.QUESTION_RESULTS);
    assert.equal(current().steal, null);
  });

  test('single player -> no steal phase', () => {
    setupRoom(1);
    warmUpRound();
    ask({ stealEnabled: true });
    answer('p1', 'yes');
    gameState.lockQuestion(room);
    assert.equal(room.phase, PHASES.QUESTION_RESULTS);
  });

  test('every other player on 0 points -> no steal phase', () => {
    setupRoom(3);
    ask({ stealEnabled: true }); // first question: everyone else on 0
    answer('p1', 'yes');
    gameState.lockQuestion(room);
    assert.equal(room.phase, PHASES.QUESTION_RESULTS);
  });

  test('winner already disconnected at lock time -> no steal phase', () => {
    setupRoom(3);
    warmUpRound();
    ask({ stealEnabled: true });
    answer('p1', 'yes');
    gameState.setPlayerConnected(room, 'p1', false);
    gameState.lockQuestion(room);
    assert.equal(room.phase, PHASES.QUESTION_RESULTS);
  });
});

// ---------------------------------------------------------------------------
// resolving the steal
// ---------------------------------------------------------------------------

describe('steal flow', () => {
  function toStealPhase() {
    setupRoom(3);
    warmUpRound(); // everyone on 100
    ask({ stealEnabled: true });
    answer('p1', 'yes'); // winner, -> 200
    answer('p2', 'yes'); // -> 200
    answer('p3', 'no'); // stays 100
    gameState.lockQuestion(room);
    assert.equal(room.phase, PHASES.STEAL);
  }

  test('stealing moves half the base value from target to winner', () => {
    toStealPhase();
    const result = choose('p1', 'p2');
    assert.equal(result.ok, true);
    assert.equal(room.phase, PHASES.QUESTION_RESULTS);
    assert.deepEqual(scores(), { p1: 250, p2: 150, p3: 100 });
    assert.equal(current().steal.outcome, 'stole');
    assert.equal(current().steal.amount, 50);
  });

  test('a target with fewer points loses only what they have; winner gains only that', () => {
    setupRoom(3);
    warmUpRound(30); // everyone on 30
    ask({ stealEnabled: true });
    answer('p1', 'yes'); // p1 -> 130
    gameState.lockQuestion(room);
    assert.equal(choose('p1', 'p2').ok, true);
    assert.deepEqual(scores(), { p1: 160, p2: 0, p3: 30 });
    assert.equal(current().steal.amount, 30);
  });

  test('skipping changes nobody\'s score', () => {
    toStealPhase();
    assert.equal(choose('p1', null).ok, true);
    assert.equal(room.phase, PHASES.QUESTION_RESULTS);
    assert.equal(current().steal.outcome, 'skipped');
    assert.deepEqual(scores(), { p1: 200, p2: 200, p3: 100 });
  });

  test('the steal timeout (STEAL_TIME_LIMIT_SECONDS) counts as no steal', () => {
    toStealPhase();
    assert.equal(current().steal.endsAt - Date.now(), config.STEAL_TIME_LIMIT_SECONDS * 1000);
    mock.timers.tick(config.STEAL_TIME_LIMIT_SECONDS * 1000 - 1);
    assert.equal(room.phase, PHASES.STEAL, 'still open just before the deadline');
    mock.timers.tick(config.ANSWER_GRACE_MS + 2);
    assert.equal(room.phase, PHASES.QUESTION_RESULTS);
    assert.equal(current().steal.outcome, 'timeout');
    assert.deepEqual(scores(), { p1: 200, p2: 200, p3: 100 });
    assert.equal(choose('p1', 'p2').error.code, 'bad_phase');
  });

  test('the winner disconnecting counts as no steal', () => {
    toStealPhase();
    gameState.setPlayerConnected(room, 'p1', false);
    assert.equal(room.phase, PHASES.QUESTION_RESULTS);
    assert.equal(current().steal.outcome, 'disconnected');
    assert.deepEqual(scores(), { p1: 200, p2: 200, p3: 100 });
  });

  test('a steal applies only once (duplicate submissions rejected)', () => {
    toStealPhase();
    assert.equal(choose('p1', 'p2').ok, true);
    const again = choose('p1', 'p3');
    assert.equal(again.ok, false);
    assert.deepEqual(scores(), { p1: 250, p2: 150, p3: 100 });
    // the pending timer was cleared, so nothing else happens later either
    mock.timers.tick(60_000);
    assert.deepEqual(scores(), { p1: 250, p2: 150, p3: 100 });
  });

  test('scores stay correct when recomputed later (steal is derived, not incremented)', () => {
    toStealPhase();
    choose('p1', 'p2');
    gameState.recomputeScores(room);
    gameState.recomputeScores(room);
    assert.deepEqual(scores(), { p1: 250, p2: 150, p3: 100 });
    gameState.endQuiz(room);
    assert.deepEqual(scores(), { p1: 250, p2: 150, p3: 100 });
  });

  test('next question works after a steal', () => {
    toStealPhase();
    choose('p1', 'p2');
    assert.equal(gameState.nextQuestion(room).ok, true);
    assert.equal(room.phase, PHASES.LOBBY);
  });

  test('ending the quiz mid-steal cancels it', () => {
    toStealPhase();
    gameState.endQuiz(room);
    assert.equal(room.phase, PHASES.FINISHED);
    assert.equal(current().steal.outcome, 'cancelled');
    assert.deepEqual(scores(), { p1: 200, p2: 200, p3: 100 });
    mock.timers.tick(60_000);
    assert.equal(room.phase, PHASES.FINISHED);
  });
});

// ---------------------------------------------------------------------------
// invalid requests
// ---------------------------------------------------------------------------

describe('invalid steal requests', () => {
  function toStealPhase() {
    setupRoom(3);
    warmUpRound();
    ask({ stealEnabled: true });
    answer('p1', 'yes');
    gameState.lockQuestion(room);
    assert.equal(room.phase, PHASES.STEAL);
  }

  test('wrong player', () => {
    toStealPhase();
    assert.equal(choose('p2', 'p3').error.code, 'not_winner');
    assert.equal(choose('host', 'p3').error.code, 'not_winner');
    assert.equal(room.phase, PHASES.STEAL);
  });

  test('wrong phase', () => {
    setupRoom(3);
    warmUpRound();
    ask({ stealEnabled: true });
    assert.equal(choose('p1', 'p2').error.code, 'bad_phase'); // QUESTION_ACTIVE
  });

  test('stale question id', () => {
    toStealPhase();
    assert.equal(choose('p1', 'p2', 'q1').error.code, 'stale_question');
  });

  test('cannot target yourself, unknown players, or 0-point players', () => {
    toStealPhase();
    assert.equal(choose('p1', 'p1').error.code, 'bad_target');
    assert.equal(choose('p1', 'ghost').error.code, 'bad_target');
    room.players.p3.score = 0; // simulate a broke player
    assert.equal(choose('p1', 'p3').error.code, 'bad_target');
    assert.equal(room.phase, PHASES.STEAL);
  });

  test('cannot target a disconnected player', () => {
    toStealPhase();
    gameState.setPlayerConnected(room, 'p2', false);
    assert.equal(room.phase, PHASES.STEAL);
    assert.equal(choose('p1', 'p2').error.code, 'bad_target');
    assert.equal(choose('p1', 'p3').ok, true);
  });

  test('cannot target a removed player', () => {
    toStealPhase();
    delete room.players.p2;
    assert.equal(choose('p1', 'p2').error.code, 'bad_target');
  });
});

// ---------------------------------------------------------------------------
// snapshots (the client boundary)
// ---------------------------------------------------------------------------

describe('snapshots', () => {
  test('only the winner receives the target list; everyone sees who is choosing', () => {
    setupRoom(3);
    warmUpRound();
    ask({ stealEnabled: true });
    answer('p1', 'yes');
    gameState.lockQuestion(room);

    const winnerView = sync.playerSnapshot(room, 'p1');
    const otherView = sync.playerSnapshot(room, 'p2');
    const hostView = sync.hostSnapshot(room);

    assert.equal(winnerView.stealChoice.amount, 50);
    assert.deepEqual(winnerView.stealChoice.targets.map((t) => t.id), ['p2', 'p3']);
    assert.equal(otherView.stealChoice, null);
    assert.equal(otherView.steal.winnerName, 'P1');
    assert.equal(otherView.result, null, 'results are not revealed during the steal');
    assert.equal(hostView.steal.status, 'choosing');

    choose('p1', 'p3');
    const after = sync.playerSnapshot(room, 'p3');
    assert.equal(after.steal.outcome, 'stole');
    assert.equal(after.steal.targetName, 'P3');
    assert.equal(after.steal.amount, 50);
  });
});
