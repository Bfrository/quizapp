/**
 * server/sockets/index.js
 * -----------------------------------------------------------------------------
 * Wires Socket.io to the game.
 *
 * THE ONE-WAY DATA FLOW (worth internalising before adding features):
 *
 *   client emit  ->  handler (host/playerHandlers.js)  ->  gameState mutation
 *                                                              |
 *                                    gameState.events 'roomChanged'
 *                                                              |
 *                                       sync.broadcastRoom(io, room)
 *                                                              v
 *                              every socket in the room gets ROOM_SYNC
 *
 * Handlers never broadcast themselves. Any new mutation added to gameState is
 * therefore broadcast automatically -- there is no second place to remember.
 *
 * RECONNECT (see also public/js/identity.js and the README):
 *   Every browser mints a random `clientId` once and keeps it in localStorage,
 *   together with the room it is in and whether it is host or player. On
 *   connect it sends SESSION_HELLO with those, and the server reattaches the
 *   socket to the existing player/host record -- name, score and place in the
 *   game intact. socket.id is never used as an identity; it changes on every
 *   reconnect, whereas clientId does not.
 */

const EVENTS = require('../../shared/events');
const gameState = require('../state/gameState');
const sync = require('./sync');
const hostHandlers = require('./hostHandlers');
const playerHandlers = require('./playerHandlers');

/**
 * Is this client still present in the room through some OTHER socket?
 * Guards against a second tab's disconnect marking the user as gone.
 */
function hasOtherSocket(io, socket, roomCode, clientId) {
  for (const other of io.sockets.sockets.values()) {
    if (other.id === socket.id) continue;
    if (!other.connected || !other.data) continue;
    if (other.data.roomCode === roomCode && other.data.clientId === clientId) return true;
  }
  return false;
}

/** @param {import('socket.io').Server} io */
function registerSocketHandlers(io) {
  // Single central broadcaster: every state change reaches every client here.
  gameState.events.on('roomChanged', (room) => {
    sync.broadcastRoom(io, room);
  });

  // A closed room's occupants are told to start over rather than being left
  // staring at a frozen screen.
  gameState.events.on('roomClosed', ({ code }) => {
    for (const socket of io.sockets.sockets.values()) {
      if (socket.data && socket.data.roomCode === code) {
        socket.emit(EVENTS.SESSION_INVALID, { reason: 'room_closed' });
        socket.data.roomCode = null;
        socket.data.role = null;
        socket.leave(code);
      }
    }
  });

  io.on('connection', (socket) => {
    // Identity for this socket, filled in by SESSION_HELLO / join / create.
    socket.data = { clientId: null, roomCode: null, role: null };

    /**
     * SESSION_HELLO { clientId, roomCode?, role? }
     * Sent by every client right after connecting. With a roomCode + role it is
     * a reconnect attempt; without, it just registers the client's identity.
     */
    socket.on(EVENTS.SESSION_HELLO, (payload = {}, ack) => {
      socket.data.clientId = payload.clientId || null;

      if (!payload.clientId || !payload.roomCode || !payload.role) {
        if (typeof ack === 'function') ack({ ok: true, restored: false });
        return;
      }

      const result = gameState.restoreSession({
        clientId: payload.clientId,
        roomCode: payload.roomCode,
        role: payload.role,
      });

      if (!result.ok) {
        socket.emit(EVENTS.SESSION_INVALID, { reason: result.error.code });
        if (typeof ack === 'function') ack({ ok: false, error: result.error });
        return;
      }

      socket.data.role = result.role;
      socket.data.roomCode = result.room.code;
      socket.join(result.room.code);

      console.log(
        `[session] restored ${result.role} ${payload.clientId.slice(0, 8)} in room ${result.room.code}`
      );

      // restoreSession already broadcast to the room; this makes sure THIS
      // socket has a snapshot even if the broadcast raced its join().
      sync.sendSnapshot(socket, result.room);
      if (typeof ack === 'function') ack({ ok: true, restored: true, role: result.role });
    });

    hostHandlers.register(io, socket);
    playerHandlers.register(io, socket);

    socket.on('disconnect', (reason) => {
      const { roomCode, clientId, role } = socket.data || {};
      if (!roomCode || !clientId) return;

      const room = gameState.getRoom(roomCode);
      if (!room) return;

      // Another tab of the same user is still open -- nothing to do.
      if (hasOtherSocket(io, socket, roomCode, clientId)) return;

      if (role === 'host') {
        // The room deliberately survives: the whole game depends on the host,
        // so they get to come back (see gameState.startJanitor for the eventual
        // cleanup of rooms that are never reclaimed).
        console.log(`[session] host left room ${roomCode} (${reason}) -- room kept alive`);
        gameState.setHostConnected(room, false);
      } else {
        gameState.setPlayerConnected(room, clientId, false);
      }
    });
  });
}

module.exports = { registerSocketHandlers };
