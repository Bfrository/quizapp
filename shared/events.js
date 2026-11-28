/**
 * shared/events.js
 * -----------------------------------------------------------------------------
 * Canonical names of every Socket.io event used by this app.
 *
 * This file is loaded BOTH by the Node server (`require`) and by the browser
 * (`<script src="/shared/events.js">`, which puts it on `window.Quiz.EVENTS`).
 * Never hard-code an event string anywhere else -- import it from here so that
 * renaming an event is a single-line change.
 *
 * ============================ SOCKET EVENT FLOW ==============================
 *
 * The server is the single source of truth. Almost all server -> client
 * communication happens through ONE event: `ROOM_SYNC`, which carries a full
 * (role-filtered) snapshot of the room. Clients render themselves purely from
 * the latest snapshot they received.
 *
 * Why a full snapshot instead of lots of granular events?
 *   - Reconnect handling becomes trivial: a reconnecting client just gets the
 *     current snapshot and is instantly back in sync.
 *   - Adding a feature usually means adding a field to the snapshot, not
 *     inventing (and versioning) a new event.
 *   - Clients cannot drift out of sync by missing an incremental update.
 *
 * A handful of extra events exist only for things a snapshot cannot express:
 *   - one-off replies to a request (`ROOM_CREATED`, `JOIN_ACCEPTED`)
 *   - transient messages (`ERROR_MESSAGE`, `SESSION_INVALID`)
 *
 * ---------------------------- CLIENT -> SERVER --------------------------------
 * Every client emit takes a payload object and (optionally) an ack callback.
 *
 *   SESSION_HELLO        { clientId, roomCode?, role? }
 *                        Sent by every client immediately after connecting.
 *                        If roomCode/role are present the server tries to
 *                        restore an existing session (see server/state/gameState.js).
 *
 *   HOST_CREATE_ROOM     { clientId }                     -> ROOM_CREATED
 *   HOST_CREATE_QUESTION { draft }                         (see shared/questionTypes.js)
 *   HOST_LOCK_QUESTION   { }        close answering early
 *   HOST_LOCK_GUESSING   { }        close drawing-guessing early
 *   HOST_GRADE_GUESS     { guesserId, correct, points? }   manual drawing grading
 *   HOST_GRADE_GRID      { playerId, marks: boolean[16], points? }  4x4 grid
 *                        grading; marks is the FULL set, points null = auto
 *   HOST_REVEAL_RESULTS  { }        finish review -> per-question results
 *   HOST_NEXT_QUESTION   { }        results -> question builder
 *   HOST_END_QUIZ        { }        -> final leaderboard
 *   HOST_CLOSE_ROOM      { }        LOBBY only: delete the room; everyone
 *                                   gets SESSION_INVALID { reason: 'room_closed' }
 *   HOST_ADJUST_SCORE    { playerId, amount }  LOBBY only: add (amount > 0) or
 *                                   remove (amount < 0) points by hand
 *
 *   PLAYER_JOIN_ROOM     { roomCode }                      -> JOIN_ACCEPTED
 *   PLAYER_SET_NAME      { name }    completes the join, adds player to room
 *   PLAYER_SUBMIT_ANSWER { questionId, value }
 *   PLAYER_SUBMIT_DRAWING{ questionId, imageData }         PNG data URL
 *   PLAYER_SUBMIT_GUESS  { questionId, guess }
 *   PLAYER_STEAL_CHOICE  { questionId, targetId }          STEAL phase, winner
 *                        only. targetId null => "don't steal". Final: the
 *                        first valid choice resolves the steal.
 *
 * ---------------------------- SERVER -> CLIENT --------------------------------
 *   ROOM_SYNC       Full role-filtered room snapshot. Sent on every state
 *                   change and on (re)connect. THE main event.
 *   ROOM_CREATED    { roomCode, joinUrl, qrDataUrl }  reply to HOST_CREATE_ROOM
 *   JOIN_ACCEPTED   { roomCode }  room code was valid, now ask for a name
 *   SESSION_INVALID { reason }    stored session could not be restored;
 *                                 client should clear localStorage and restart
 *   ERROR_MESSAGE   { code, message }  human-readable, safe to toast
 * =============================================================================
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.Quiz = root.Quiz || {};
    root.Quiz.EVENTS = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  return {
    // --- client -> server: session / lifecycle ---
    SESSION_HELLO: 'session:hello',

    // --- client -> server: host actions ---
    HOST_CREATE_ROOM: 'host:createRoom',
    HOST_CREATE_QUESTION: 'host:createQuestion',
    HOST_LOCK_QUESTION: 'host:lockQuestion',
    HOST_LOCK_GUESSING: 'host:lockGuessing',
    HOST_GRADE_GUESS: 'host:gradeGuess',
    HOST_GRADE_GRID: 'host:gradeGrid',
    HOST_REVEAL_RESULTS: 'host:revealResults',
    HOST_NEXT_QUESTION: 'host:nextQuestion',
    HOST_END_QUIZ: 'host:endQuiz',
    HOST_CLOSE_ROOM: 'host:closeRoom',
    HOST_ADJUST_SCORE: 'host:adjustScore',

    // --- client -> server: player actions ---
    PLAYER_JOIN_ROOM: 'player:joinRoom',
    PLAYER_SET_NAME: 'player:setName',
    PLAYER_SUBMIT_ANSWER: 'player:submitAnswer',
    PLAYER_SUBMIT_DRAWING: 'player:submitDrawing',
    PLAYER_SUBMIT_GUESS: 'player:submitGuess',
    PLAYER_STEAL_CHOICE: 'player:stealChoice',

    // --- server -> client ---
    ROOM_SYNC: 'room:sync',
    ROOM_CREATED: 'room:created',
    JOIN_ACCEPTED: 'join:accepted',
    SESSION_INVALID: 'session:invalid',
    ERROR_MESSAGE: 'error:message',
  };
});
