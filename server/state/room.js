/**
 * server/state/room.js
 * -----------------------------------------------------------------------------
 * The shape of a room, and small PURE helpers for reading one.
 *
 * Nothing here mutates game state or touches sockets/timers -- that all lives
 * in server/state/gameState.js. Keeping the data model side-effect free makes
 * it easy to serialise a room straight into a database row/document later.
 *
 * ------------------------------- DATA MODEL ----------------------------------
 * Room {
 *   code            string   normalized (lower-case, letters only) room code
 *   createdAt       number   epoch ms
 *   updatedAt       number   epoch ms, bumped on every mutation
 *   hostClientId    string   the host's persisted identity (localStorage)
 *   hostConnected   boolean
 *   hostLastSeenAt  number
 *   joinUrl         string   URL encoded in the QR code
 *   qrDataUrl       string   PNG data URL of the QR code
 *   phase           string   see shared/gamePhases.js
 *   players         { [playerId]: Player }
 *   playerOrder     string[] player ids in join order (stable list rendering)
 *   questions       Question[]
 *   currentQuestionIndex number  -1 before the first question
 *   adjustments     Adjustment[]  host's manual point changes, oldest first
 * }
 *
 * Adjustment {
 *   id              number  1, 2, 3, ... (per room)
 *   playerId        string
 *   amount          number  non-zero integer; negative = points taken away
 *   afterQuestions  number  how many questions had been asked at the time, so
 *                           recomputeScores can replay it at the right point
 *   at              number  epoch ms
 * }
 *
 * Player {
 *   id            string   the client's persisted id (localStorage), NOT socket.id
 *   name          string
 *   score         number   DERIVED cache -- recomputed from awarded points
 *   connected     boolean
 *   joinedAt      number
 *   lastSeenAt    number
 * }
 *
 * Question {
 *   id                   string  'q1', 'q2', ...
 *   index                number  0-based
 *   type                 string  see shared/questionTypes.js
 *   prompt               string
 *   timeLimitSeconds     number
 *   startedAt / endsAt   number  epoch ms (server-authoritative countdown)
 *   lockedAt             number|null
 *   resultsRevealedAt    number|null
 *   answers              { [playerId]: Answer }        auto-graded types
 *   answerSeq            number  server arrival counter, stamps Answer.seq
 *   // --- steal (auto-graded types only) ---
 *   stealEnabled         boolean host setting; missing/non-true => off
 *   steal                Steal|null  set when the STEAL phase starts
 *   // --- drawing questions only ---
 *   words                { [playerId]: string }        secret word per player
 *   drawings             { [playerId]: Drawing }
 *   guessAssignments     { [guesserId]: drawerId }
 *   guesses              { [guesserId]: Guess }
 *   guessEndsAt          number|null
 *   guessTimeLimitSeconds number
 * }
 *
 * Answer  { value, submittedAt, seq, correct: boolean|null, pointsAwarded: number }
 * Steal   {
 *   winnerId    string  first player to lock in a correct answer
 *   endsAt      number  epoch ms deadline for the winner's choice
 *   status      'choosing' | 'resolved'
 *   outcome     null | 'stole' | 'skipped' | 'timeout' | 'disconnected' | 'cancelled'
 *   targetId    string|null
 *   amount      number  points actually moved (already clamped); 0 unless 'stole'
 *   resolvedAt  number|null
 * }
 * Drawing { imageData, submittedAt }
 * Guess   { guess, submittedAt, correct: boolean|null, pointsAwarded: number, gradedAt }
 * -----------------------------------------------------------------------------
 */

const PHASES = require('../../shared/gamePhases');
const { QUESTION_TYPE_DEFS } = require('../../shared/questionTypes');

/** @returns {object} a fresh room in the LOBBY phase. */
function createRoom({ code, hostClientId, joinUrl, qrDataUrl }) {
  const now = Date.now();
  return {
    code,
    createdAt: now,
    updatedAt: now,
    hostClientId,
    hostConnected: true,
    hostLastSeenAt: now,
    joinUrl,
    qrDataUrl,
    phase: PHASES.LOBBY,
    players: {},
    playerOrder: [],
    questions: [],
    currentQuestionIndex: -1,
    adjustments: [],
  };
}

/** @returns {object} a fresh player on 0 points. */
function createPlayer({ id, name }) {
  const now = Date.now();
  return {
    id,
    name,
    score: 0,
    connected: true,
    joinedAt: now,
    lastSeenAt: now,
  };
}

/**
 * Turn a validated draft (from shared/questionTypes.js) into a stored question.
 * Timing fields are filled in by gameState when the question actually starts.
 */
function createQuestion({ draft, index }) {
  return Object.assign(
    {
      id: `q${index + 1}`,
      index,
      startedAt: null,
      endsAt: null,
      lockedAt: null,
      resultsRevealedAt: null,
      answers: {},
      answerSeq: 0,
      // Defaults first so the validated draft can override them.
      stealEnabled: false,
      steal: null,
      words: {},
      drawings: {},
      guessAssignments: {},
      guesses: {},
      guessEndsAt: null,
    },
    draft
  );
}

/** @returns {object|null} the question currently in play, if any. */
function currentQuestion(room) {
  if (!room || room.currentQuestionIndex < 0) return null;
  return room.questions[room.currentQuestionIndex] || null;
}

/** @returns {object|undefined} definition entry for a question's type. */
function typeDef(question) {
  return question ? QUESTION_TYPE_DEFS[question.type] : undefined;
}

/** Player ids in join order. */
function playerIds(room) {
  return room.playerOrder.filter((id) => Boolean(room.players[id]));
}

/** Players in join order. */
function playerList(room) {
  return playerIds(room).map((id) => room.players[id]);
}

/** Currently connected players, in join order. */
function connectedPlayers(room) {
  return playerList(room).filter((p) => p.connected);
}

/** Is this room completely unattended (host gone, every player gone)? */
function isAbandoned(room) {
  return !room.hostConnected && connectedPlayers(room).length === 0;
}

/** Newest activity timestamp, used by the idle-room janitor. */
function lastActivityAt(room) {
  const stamps = [room.updatedAt, room.hostLastSeenAt].concat(
    playerList(room).map((p) => p.lastSeenAt)
  );
  return Math.max.apply(null, stamps);
}

module.exports = {
  createRoom,
  createPlayer,
  createQuestion,
  currentQuestion,
  typeDef,
  playerIds,
  playerList,
  connectedPlayers,
  isAbandoned,
  lastActivityAt,
};
