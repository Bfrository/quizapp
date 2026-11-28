/**
 * server/sockets/hostHandlers.js
 * -----------------------------------------------------------------------------
 * Socket events only the host may send. Every handler here:
 *   1. resolves the socket's room and checks the sender really is its host
 *   2. calls exactly one function in server/state/gameState.js
 *   3. relays any error back to the caller
 *
 * It never mutates state itself and never broadcasts -- gameState emits
 * `roomChanged` and server/sockets/index.js does the broadcasting. Keeping that
 * one-way flow is what stops "who updates whom" bugs as the app grows.
 *
 * Handlers accept an optional ack callback so the client can await a result:
 *   socket.emit(EVENTS.HOST_LOCK_QUESTION, {}, (res) => { ... })
 */

const EVENTS = require('../../shared/events');
const gameState = require('../state/gameState');
const sync = require('./sync');
const { validateQuestionDraft } = require('../../shared/questionTypes');
const { buildJoinLink } = require('../util/joinLink');

/** Reply through the ack callback if the client supplied one. */
function reply(ack, payload) {
  if (typeof ack === 'function') ack(payload);
  return payload;
}

/**
 * Resolve the room this socket hosts, or report why not.
 * @returns {object|null} the room, or null (an error was already sent)
 */
function requireHostRoom(socket) {
  if (socket.data.role !== 'host' || !socket.data.roomCode) {
    sync.sendError(socket, { code: 'not_host', message: 'You are not hosting a room.' });
    return null;
  }
  const room = gameState.getRoom(socket.data.roomCode);
  if (!room) {
    socket.emit(EVENTS.SESSION_INVALID, { reason: 'room_not_found' });
    return null;
  }
  if (room.hostClientId !== socket.data.clientId) {
    sync.sendError(socket, { code: 'not_host', message: 'You are not the host of this room.' });
    return null;
  }
  return room;
}

/**
 * Run a gameState mutation on behalf of the host and relay the outcome.
 * @param {(room: object) => {ok: boolean, error?: object}} mutate
 */
function hostAction(socket, ack, mutate) {
  const room = requireHostRoom(socket);
  if (!room) return reply(ack, { ok: false, error: { code: 'not_host' } });

  const result = mutate(room);
  if (!result.ok) {
    sync.sendError(socket, result.error);
    return reply(ack, result);
  }
  return reply(ack, { ok: true });
}

/**
 * @param {import('socket.io').Server} io
 * @param {import('socket.io').Socket} socket
 */
function register(io, socket) {
  /**
   * HOST_CREATE_ROOM { clientId } -> ROOM_CREATED { roomCode, joinUrl, qrDataUrl }
   * Also binds this socket to the new room so it starts receiving snapshots.
   */
  socket.on(EVENTS.HOST_CREATE_ROOM, async (payload = {}, ack) => {
    const clientId = payload.clientId || socket.data.clientId;
    if (!clientId) {
      return reply(ack, { ok: false, error: { code: 'bad_request', message: 'Missing client id.' } });
    }

    // The room code has to exist before we can build its join link, so create
    // the room first and attach the link immediately afterwards.
    const created = gameState.createRoom({ hostClientId: clientId });
    if (!created.ok) {
      sync.sendError(socket, created.error);
      return reply(ack, created);
    }

    const room = created.room;
    const { joinUrl, qrDataUrl } = await buildJoinLink(room.code, socket.handshake);
    gameState.setJoinLink(room, { joinUrl, qrDataUrl });

    socket.data.clientId = clientId;
    socket.data.role = 'host';
    socket.data.roomCode = room.code;
    socket.join(room.code);

    socket.emit(EVENTS.ROOM_CREATED, {
      roomCode: room.code,
      joinUrl,
      qrDataUrl,
    });
    sync.sendSnapshot(socket, room);

    console.log(`[host] room ${room.code} created (host ${clientId.slice(0, 8)})`);
    return reply(ack, { ok: true, roomCode: room.code, joinUrl, qrDataUrl });
  });

  /**
   * HOST_CREATE_QUESTION { draft }
   * The draft is validated with the SAME shared validator the host UI used --
   * the client's validation is a convenience, this one is the rule.
   */
  socket.on(EVENTS.HOST_CREATE_QUESTION, (payload = {}, ack) => {
    const room = requireHostRoom(socket);
    if (!room) return reply(ack, { ok: false, error: { code: 'not_host' } });

    const validation = validateQuestionDraft(payload.draft);
    if (!validation.ok) {
      const error = { code: 'invalid_question', message: validation.errors.join(' ') };
      sync.sendError(socket, error);
      return reply(ack, { ok: false, error, errors: validation.errors });
    }

    const result = gameState.startQuestion(room, validation.question);
    if (!result.ok) {
      sync.sendError(socket, result.error);
      return reply(ack, result);
    }
    return reply(ack, { ok: true, questionId: result.question.id });
  });

  /** HOST_LOCK_QUESTION -- close answering early. */
  socket.on(EVENTS.HOST_LOCK_QUESTION, (payload, ack) =>
    hostAction(socket, ack, (room) => gameState.lockQuestion(room, { auto: false }))
  );

  /** HOST_LOCK_GUESSING -- close the drawing-guessing window early. */
  socket.on(EVENTS.HOST_LOCK_GUESSING, (payload, ack) =>
    hostAction(socket, ack, (room) => gameState.lockGuessing(room))
  );

  /** HOST_GRADE_GRID { playerId, marks, points? } -- tick correct grid cells. */
  socket.on(EVENTS.HOST_GRADE_GRID, (payload = {}, ack) =>
    hostAction(socket, ack, (room) =>
      gameState.gradeGrid(room, {
        playerId: payload && payload.playerId != null ? String(payload.playerId) : null,
        marks: payload && payload.marks,
        points: payload ? payload.points : undefined,
      })
    )
  );

  /** HOST_GRADE_GUESS { guesserId, correct, points? } -- manual drawing grading. */
  socket.on(EVENTS.HOST_GRADE_GUESS, (payload = {}, ack) =>
    hostAction(socket, ack, (room) =>
      gameState.gradeGuess(room, {
        guesserId: payload.guesserId,
        correct: payload.correct,
        points: payload.points,
      })
    )
  );

  /** HOST_REVEAL_RESULTS -- finish review, show everyone their result. */
  socket.on(EVENTS.HOST_REVEAL_RESULTS, (payload, ack) =>
    hostAction(socket, ack, (room) => gameState.revealResults(room))
  );

  /** HOST_NEXT_QUESTION -- back to the question builder. */
  socket.on(EVENTS.HOST_NEXT_QUESTION, (payload, ack) =>
    hostAction(socket, ack, (room) => gameState.nextQuestion(room))
  );

  /** HOST_END_QUIZ -- freeze the final leaderboard. */
  socket.on(EVENTS.HOST_END_QUIZ, (payload, ack) =>
    hostAction(socket, ack, (room) => gameState.endQuiz(room))
  );

  /**
   * HOST_CLOSE_ROOM -- shut the room from the lobby. Every socket in the room
   * (the host's included) receives SESSION_INVALID { reason: 'room_closed' }
   * from the `roomClosed` listener in server/sockets/index.js.
   */
  socket.on(EVENTS.HOST_CLOSE_ROOM, (payload, ack) =>
    hostAction(socket, ack, (room) => gameState.closeLobby(room))
  );

  /** HOST_ADJUST_SCORE { playerId, amount } -- manual +/- points in the lobby. */
  socket.on(EVENTS.HOST_ADJUST_SCORE, (payload = {}, ack) =>
    hostAction(socket, ack, (room) =>
      gameState.adjustScore(room, {
        playerId: payload && payload.playerId != null ? String(payload.playerId) : null,
        amount: payload && payload.amount,
      })
    )
  );
}

module.exports = { register };
