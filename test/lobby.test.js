/**
 * test/lobby.test.js
 * -----------------------------------------------------------------------------
 * Closing a room from the lobby (gameState.closeLobby).
 */

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const gameState = require('../server/state/gameState');
const PHASES = require('../shared/gamePhases');
const { validateQuestionDraft, QUESTION_TYPES } = require('../shared/questionTypes');

let room;
let closed;
const onClosed = (payload) => closed.push(payload.code);

function setup() {
  closed = [];
  gameState.events.on('roomClosed', onClosed);
  room = gameState.createRoom({ hostClientId: 'host' }).room;
  gameState.addPlayer(room, { playerId: 'p1', name: 'P1' });
}

afterEach(() => {
  gameState.events.off('roomClosed', onClosed);
  if (room) gameState.closeRoom(room.code);
  room = null;
});

test('the host can close the room while waiting in the lobby', () => {
  setup();
  assert.equal(room.phase, PHASES.LOBBY);
  assert.equal(gameState.closeLobby(room).ok, true);
  assert.equal(gameState.getRoom(room.code), null, 'room is gone');
  assert.deepEqual(closed, [room.code], 'clients are told (roomClosed event)');
});

test('closing is refused once a question is running', () => {
  setup();
  const draft = validateQuestionDraft({
    type: QUESTION_TYPES.SINGLE_ANSWER,
    prompt: 'Q?',
    correctAnswer: 'a',
    timeLimitSeconds: 30,
  }).question;
  gameState.startQuestion(room, draft);

  const result = gameState.closeLobby(room);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'bad_phase');
  assert.ok(gameState.getRoom(room.code), 'room still exists');
  assert.deepEqual(closed, []);
});
