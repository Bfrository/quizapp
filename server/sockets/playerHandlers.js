/**
 * server/sockets/playerHandlers.js
 * -----------------------------------------------------------------------------
 * Socket events players send. Same contract as hostHandlers.js: validate the
 * sender, call one gameState function, relay the outcome. Broadcasting is
 * handled centrally in server/sockets/index.js.
 *
 * Joining is two steps on purpose, matching the UI:
 *   PLAYER_JOIN_ROOM  { roomCode }  -> is this code real?    -> JOIN_ACCEPTED
 *   PLAYER_SET_NAME   { name }      -> actually enter the room
 * A client is only added to the room (and only then worth persisting in
 * localStorage) once it has a name.
 */

const EVENTS = require('../../shared/events');
const gameState = require('../state/gameState');
const sync = require('./sync');
const { normalizeRoomCode, LIMITS, cleanText } = require('../../shared/text');

function reply(ack, payload) {
  if (typeof ack === 'function') ack(payload);
  return payload;
}

/**
 * Resolve the room this socket has joined.
 * @returns {object|null} null if the session is no longer valid (error sent)
 */
function requirePlayerRoom(socket) {
  if (!socket.data.roomCode || !socket.data.clientId) {
    sync.sendError(socket, { code: 'no_room', message: 'You are not in a room.' });
    return null;
  }
  const room = gameState.getRoom(socket.data.roomCode);
  if (!room) {
    socket.emit(EVENTS.SESSION_INVALID, { reason: 'room_not_found' });
    return null;
  }
  return room;
}

/** Shared wrapper for every in-game player action (submits, steal choice). */
function playerAction(socket, ack, mutate) {
  const room = requirePlayerRoom(socket);
  if (!room) return reply(ack, { ok: false, error: { code: 'no_room' } });

  const result = mutate(room, socket.data.clientId);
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
   * PLAYER_JOIN_ROOM { roomCode } -> JOIN_ACCEPTED { roomCode }
   * Validates the code only. Room codes are case-insensitive and letters-only,
   * so "Brave Panda", "bravepanda" and "BRAVEPANDA" are the same room.
   */
  socket.on(EVENTS.PLAYER_JOIN_ROOM, (payload = {}, ack) => {
    const code = normalizeRoomCode(payload.roomCode);
    if (!code) {
      const error = { code: 'bad_code', message: 'Enter a room code.' };
      sync.sendError(socket, error);
      return reply(ack, { ok: false, error });
    }
    const room = gameState.getRoom(code);
    if (!room) {
      const error = { code: 'room_not_found', message: 'No room with that code.' };
      sync.sendError(socket, error);
      return reply(ack, { ok: false, error });
    }

    // Provisionally attach the socket to the room so it can receive snapshots,
    // but the player does not exist in the game until PLAYER_SET_NAME.
    socket.data.role = 'player';
    socket.data.roomCode = room.code;
    socket.join(room.code);

    socket.emit(EVENTS.JOIN_ACCEPTED, { roomCode: room.code });
    return reply(ack, { ok: true, roomCode: room.code });
  });

  /**
   * PLAYER_SET_NAME { name }
   * Completes the join (or renames an existing player). This is the point at
   * which the client should persist { clientId, roomCode, role } to localStorage
   * so a refresh can be restored.
   */
  socket.on(EVENTS.PLAYER_SET_NAME, (payload = {}, ack) => {
    const room = requirePlayerRoom(socket);
    if (!room) return reply(ack, { ok: false, error: { code: 'no_room' } });

    const clientId = payload.clientId || socket.data.clientId;
    if (!clientId) {
      const error = { code: 'bad_request', message: 'Missing client id.' };
      sync.sendError(socket, error);
      return reply(ack, { ok: false, error });
    }
    socket.data.clientId = clientId;

    const result = gameState.addPlayer(room, {
      playerId: clientId,
      name: cleanText(payload.name, LIMITS.DISPLAY_NAME_MAX),
    });
    if (!result.ok) {
      sync.sendError(socket, result.error);
      return reply(ack, result);
    }

    console.log(`[player] ${result.player.name} joined room ${room.code}`);

    // The name may have been de-duplicated ("Sam" -> "Sam (2)"), so tell the
    // client what it actually ended up as.
    reply(ack, { ok: true, name: result.player.name, roomCode: room.code });

    // addPlayer's broadcast went out BEFORE this ack, and at that moment the
    // client had no session stored yet -- so it correctly ignored a snapshot
    // for a room it didn't think it was in. Send another one now that it does,
    // otherwise the player would sit on the name screen until the next
    // unrelated room change.
    sync.sendSnapshot(socket, room);
    return { ok: true };
  });

  /** PLAYER_SUBMIT_ANSWER { questionId, value } */
  socket.on(EVENTS.PLAYER_SUBMIT_ANSWER, (payload = {}, ack) =>
    playerAction(socket, ack, (room, playerId) =>
      gameState.submitAnswer(room, playerId, {
        questionId: payload.questionId,
        value: payload.value,
      })
    )
  );

  /** PLAYER_SUBMIT_DRAWING { questionId, imageData } -- a PNG data URL. */
  socket.on(EVENTS.PLAYER_SUBMIT_DRAWING, (payload = {}, ack) =>
    playerAction(socket, ack, (room, playerId) =>
      gameState.submitDrawing(room, playerId, {
        questionId: payload.questionId,
        imageData: payload.imageData,
      })
    )
  );

  /** PLAYER_SUBMIT_GUESS { questionId, guess } */
  socket.on(EVENTS.PLAYER_SUBMIT_GUESS, (payload = {}, ack) =>
    playerAction(socket, ack, (room, playerId) =>
      gameState.submitGuess(room, playerId, {
        questionId: payload.questionId,
        guess: payload.guess,
      })
    )
  );

  /**
   * PLAYER_STEAL_CHOICE { questionId, targetId }  -- targetId null => skip.
   * gameState verifies the sender is the question's winner, the phase, the
   * deadline and the target; this handler only passes the identity through.
   */
  socket.on(EVENTS.PLAYER_STEAL_CHOICE, (payload = {}, ack) =>
    playerAction(socket, ack, (room, playerId) =>
      gameState.submitStealChoice(room, playerId, {
        questionId: payload && payload.questionId,
        targetId: payload && payload.targetId != null ? String(payload.targetId) : null,
      })
    )
  );
}

module.exports = { register };
