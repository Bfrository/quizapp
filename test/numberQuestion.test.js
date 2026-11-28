/**
 * test/numberQuestion.test.js
 * -----------------------------------------------------------------------------
 * "Number (exact or range)" questions: parsing, draft validation, grading and
 * a full round through gameState, plus the player-snapshot boundary.
 */

const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const gameState = require('../server/state/gameState');
const sync = require('../server/sockets/sync');
const { gradeAnswer, describeCorrectAnswer } = require('../server/game/grading');
const { parseNumber, parseNumberOrRange } = require('../shared/text');
const { validateQuestionDraft, QUESTION_TYPES } = require('../shared/questionTypes');
const PHASES = require('../shared/gamePhases');

function numberQuestion(correctAnswer, extra = {}) {
  return validateQuestionDraft({
    type: QUESTION_TYPES.NUMBER,
    prompt: 'How many?',
    correctAnswer,
    timeLimitSeconds: 30,
    ...extra,
  });
}

describe('parsing', () => {
  test('ranges in every accepted spelling', () => {
    for (const text of ['70-90', '70 - 90', '70–90', '70—90', '70 to 90', '70 til 90', '70..90', '90-70']) {
      assert.deepEqual(parseNumberOrRange(text), { min: 70, max: 90 }, text);
    }
  });

  test('single numbers, decimals, negatives and digit groups', () => {
    assert.deepEqual(parseNumberOrRange('42'), { min: 42, max: 42 });
    assert.deepEqual(parseNumberOrRange('2,5-3,5'), { min: 2.5, max: 3.5 });
    assert.deepEqual(parseNumberOrRange('-10 - -5'), { min: -10, max: -5 });
    assert.deepEqual(parseNumberOrRange('1 000-2 000'), { min: 1000, max: 2000 });
  });

  test('garbage is rejected', () => {
    for (const text of ['', 'abc', '5-', '-', '70-90-100', '1e5', 'seventy']) {
      assert.equal(parseNumberOrRange(text), null, JSON.stringify(text));
    }
  });

  test('player numbers', () => {
    assert.equal(parseNumber('80'), 80);
    assert.equal(parseNumber(' 80,5 '), 80.5);
    assert.equal(parseNumber('-3'), -3);
    assert.equal(parseNumber('eighty'), null);
    assert.equal(parseNumber('70-90'), null, 'a player answers ONE number');
  });
});

describe('host draft', () => {
  test('a range becomes min/max on the question', () => {
    const v = numberQuestion('70-90');
    assert.equal(v.ok, true);
    assert.equal(v.question.min, 70);
    assert.equal(v.question.max, 90);
    assert.equal(v.question.correctAnswer, '70-90');
  });

  test('unreadable or missing answers are refused with a helpful message', () => {
    assert.match(numberQuestion('about 80').errors.join(' '), /one number .* or a range/);
    assert.match(numberQuestion('').errors.join(' '), /Enter the correct number or range/);
  });

  test('steal can be enabled (auto-graded)', () => {
    assert.equal(numberQuestion('5', { stealEnabled: true }).question.stealEnabled, true);
  });
});

describe('grading', () => {
  const q = numberQuestion('70-90').question;

  test('every number in the range is correct, both ends included', () => {
    for (const answer of ['70', '71', '80', '89.99', '90', '70,0', ' 85 ']) {
      assert.equal(gradeAnswer(q, answer), true, answer);
    }
  });

  test('numbers outside the range, and non-numbers, are wrong', () => {
    for (const answer of ['69', '69.99', '90.01', '91', '-80', '', 'eighty', '70-90']) {
      assert.equal(gradeAnswer(q, answer), false, answer);
    }
  });

  test('a single number must match exactly (decimal style does not matter)', () => {
    const exact = numberQuestion('2,5').question;
    assert.equal(gradeAnswer(exact, '2.5'), true);
    assert.equal(gradeAnswer(exact, '2,5'), true);
    assert.equal(gradeAnswer(exact, '2.6'), false);
  });

  test('the revealed answer reads as a range', () => {
    assert.equal(describeCorrectAnswer(q), '70–90');
    assert.equal(describeCorrectAnswer(numberQuestion('42').question), '42');
    assert.equal(describeCorrectAnswer(numberQuestion('-10 - -5').question), '-10 to -5');
    assert.equal(describeCorrectAnswer(numberQuestion('2,5-3,5').question), '2,5–3,5');
    assert.equal(describeCorrectAnswer(numberQuestion('2.5-3.5').question), '2.5–3.5');
  });
});

describe('a full round', () => {
  let room;
  afterEach(() => {
    if (room) gameState.closeRoom(room.code);
    room = null;
  });

  test('players in range score, others do not; players never see the range', () => {
    room = gameState.createRoom({ hostClientId: 'host' }).room;
    for (const id of ['a', 'b', 'c']) gameState.addPlayer(room, { playerId: id, name: id.toUpperCase() });

    const { question } = gameState.startQuestion(room, numberQuestion('70-90').question);

    const open = sync.playerSnapshot(room, 'a');
    assert.equal(open.question.answerKind, 'number');
    for (const leak of ['min', 'max', 'correctAnswer', 'correctAnswerText']) {
      assert.equal(open.question[leak], undefined, `${leak} must not reach players`);
    }

    gameState.submitAnswer(room, 'a', { questionId: question.id, value: '70' });
    gameState.submitAnswer(room, 'b', { questionId: question.id, value: '90,5' });
    gameState.submitAnswer(room, 'c', { questionId: question.id, value: '85' });
    gameState.lockQuestion(room);

    assert.equal(room.phase, PHASES.QUESTION_RESULTS);
    assert.deepEqual(
      ['a', 'b', 'c'].map((id) => room.players[id].score),
      [100, 0, 100]
    );
    const result = sync.playerSnapshot(room, 'b').result;
    assert.equal(result.correct, false);
    assert.equal(result.yourAnswerText, '90,5');
    assert.equal(result.correctAnswerText, '70–90');
  });
});
