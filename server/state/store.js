/**
 * server/state/store.js
 * -----------------------------------------------------------------------------
 * THE PERSISTENCE SEAM. Right now rooms live in a plain Map in this process.
 *
 * >>> SWAPPING IN A DATABASE <<<
 * Reimplement the six methods below against your store (Redis, Postgres,
 * SQLite, Mongo, ...) and nothing else in the codebase has to change, provided
 * you keep the same signatures. The only caller is server/state/gameState.js.
 *
 * Two things to know before you do that:
 *   1. The in-memory implementation returns the SAME object it stored, so
 *      gameState mutates rooms in place and `save()` is a no-op formality.
 *      A real database returns copies, so gameState's explicit `save(room)`
 *      calls after every mutation are what make it work -- they are already
 *      there for exactly this reason. Don't remove them.
 *   2. If you scale to more than one Node process you also need a shared
 *      Socket.io adapter (e.g. @socket.io/redis-adapter) so broadcasts reach
 *      clients connected to other processes, and the per-room `setTimeout`
 *      countdowns in gameState need to move somewhere shared too.
 *
 * Making these methods async is a fine change to make; gameState's callers
 * would then need `await`. Kept synchronous in v1 to keep the scaffold simple.
 */

/** @type {Map<string, object>} roomCode (normalized) -> Room */
const rooms = new Map();

/** @param {string} code normalized room code @returns {object|null} */
function get(code) {
  return rooms.get(code) || null;
}

/** @param {string} code normalized room code @returns {boolean} */
function has(code) {
  return rooms.has(code);
}

/** Insert or update. @param {object} room @returns {object} the room */
function save(room) {
  room.updatedAt = Date.now();
  rooms.set(room.code, room);
  return room;
}

/** @param {string} code @returns {boolean} whether a room was removed */
function remove(code) {
  return rooms.delete(code);
}

/** @returns {object[]} every room (used by the idle-room janitor and /health) */
function all() {
  return Array.from(rooms.values());
}

/** @returns {number} */
function count() {
  return rooms.size;
}

module.exports = { get, has, save, remove, all, count };
