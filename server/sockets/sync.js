/**
 * server/sockets/sync.js
 * -----------------------------------------------------------------------------
 * Turns a Room into the role-filtered snapshots the clients render, and pushes
 * them out over Socket.io.
 *
 * There are two views of every room:
 *   - the HOST view: everything, including correct answers, who has answered,
 *     the drawings, and the guesses awaiting manual grading.
 *   - the PLAYER view: only what that one player is allowed to know. Correct
 *     answers are withheld while a question is open, other players' answers are
 *     never included, and a player never receives their own drawing back to
 *     guess at.
 *
 * This is the security boundary of the app: if a field is not in the player
 * snapshot, it never reaches a player's browser, so nothing can be revealed by
 * poking at devtools. Add new fields with that in mind.
 */

const PHASES = require('../../shared/gamePhases');
const { QUESTION_TYPES, QUESTION_TYPE_DEFS } = require('../../shared/questionTypes');
const EVENTS = require('../../shared/events');
const roomModel = require('../state/room');
const scoring = require('../game/scoring');
const stealRules = require('../game/steal');
const { describeCorrectAnswer } = require('../game/grading');
const { formatRoomCode } = require('../game/roomCodes');

// ---------------------------------------------------------------------------
// shared pieces
// ---------------------------------------------------------------------------

function publicPlayers(room) {
  return roomModel.playerList(room).map((p) => ({
    id: p.id,
    name: p.name,
    score: p.score,
    connected: p.connected,
  }));
}

function baseSnapshot(room) {
  return {
    roomCode: room.code,
    roomCodeDisplay: formatRoomCode(room.code),
    phase: room.phase,
    hostConnected: room.hostConnected,
    /**
     * The server's clock at send time. Clients compare it against their own
     * clock once and offset every countdown by the difference, so a player
     * whose laptop clock is 20 seconds fast still sees the right timer.
     */
    serverTime: Date.now(),
    players: publicPlayers(room),
    questionNumber: room.currentQuestionIndex + 1,
    totalQuestions: room.questions.length,
    ranking: room.phase === PHASES.FINISHED ? scoring.rankPlayers(publicPlayers(room)) : null,
    steal: null,
  };
}

/**
 * Public summary of the current question's steal, identical for everyone:
 * who is choosing and, once decided, what happened. Only exists from the
 * STEAL phase onwards (gameState creates `question.steal` there).
 */
function stealSummary(room, question) {
  const steal = question && question.steal;
  if (!steal) return null;
  if (room.phase !== PHASES.STEAL && room.phase !== PHASES.QUESTION_RESULTS) return null;
  return {
    winnerId: steal.winnerId,
    winnerName: nameOf(room, steal.winnerId),
    status: steal.status,
    endsAt: steal.endsAt,
    outcome: steal.outcome,
    targetId: steal.targetId,
    targetName: steal.targetId ? nameOf(room, steal.targetId) : null,
    amount: steal.amount,
  };
}

/** Render a player's own answer as a human-readable string. */
function describeAnswerValue(question, value) {
  if (value == null || value === '') return '';
  if (question.type === QUESTION_TYPES.MULTI_SELECT) {
    const ids = Array.isArray(value) ? value : [value];
    return (question.options || [])
      .filter((o) => ids.includes(o.id))
      .map((o) => o.text)
      .join(', ');
  }
  if (question.type === QUESTION_TYPES.GRID) {
    const cells = Array.isArray(value) ? value : [];
    return `${cells.filter(Boolean).length} of ${cells.length} cells filled`;
  }
  return String(value);
}

/** The grid's (optional) labels and point value -- nothing secret in them. */
function gridInfo(question) {
  if (question.type !== QUESTION_TYPES.GRID) return null;
  return {
    size: 4,
    columnLabels: question.columnLabels || [],
    rowLabels: question.rowLabels || [],
    pointsPerCell: question.pointsPerCell,
  };
}

/** One player's grid as the host grades it / the player sees it afterwards. */
function gridAnswerView(question, answer) {
  const marks = Array.isArray(answer.marks) ? answer.marks : [];
  return {
    cells: Array.isArray(answer.value) ? answer.value : [],
    marks,
    correctCount: marks.filter(Boolean).length,
    pointsOverride: answer.pointsOverride == null ? null : answer.pointsOverride,
    pointsAwarded: answer.pointsAwarded || 0,
  };
}

// ---------------------------------------------------------------------------
// HOST view
// ---------------------------------------------------------------------------

function hostSnapshot(room) {
  const snapshot = baseSnapshot(room);
  snapshot.role = 'host';
  snapshot.joinUrl = room.joinUrl;
  snapshot.qrDataUrl = room.qrDataUrl;

  const question = roomModel.currentQuestion(room);
  if (!question || room.phase === PHASES.LOBBY || room.phase === PHASES.FINISHED) {
    snapshot.question = null;
    snapshot.live = null;
    return snapshot;
  }

  const def = QUESTION_TYPE_DEFS[question.type] || {};

  // The host authored the question, so they see all of it -- minus the drawing
  // images, which are attached separately only where they're actually needed.
  snapshot.question = {
    id: question.id,
    index: question.index,
    type: question.type,
    prompt: question.prompt,
    timeLimitSeconds: question.timeLimitSeconds,
    guessTimeLimitSeconds: question.guessTimeLimitSeconds,
    endsAt: question.endsAt,
    guessEndsAt: question.guessEndsAt,
    lockedAt: question.lockedAt,
    options: question.options || null,
    correctAnswer: question.correctAnswer || null,
    correctAnswerText: describeCorrectAnswer(question),
    autoGraded: Boolean(def.autoGraded),
    answerKind: def.answerKind,
    stealEnabled: stealRules.isStealEnabled(question),
    grid: gridInfo(question),
  };
  snapshot.steal = stealSummary(room, question);

  const players = roomModel.playerList(room);
  const live = {};

  if (question.type === QUESTION_TYPES.DRAWING) {
    live.submittedCount = Object.keys(question.drawings).length;
    live.guessedCount = Object.keys(question.guesses).length;
    live.expectedGuessCount = Object.keys(question.guessAssignments).length;
    live.submissionStatus = players.map((p) => ({
      id: p.id,
      name: p.name,
      connected: p.connected,
      word: question.words[p.id] || null,
      hasDrawing: Boolean(question.drawings[p.id]),
      hasGuess: Boolean(question.guesses[p.id]),
    }));

    // The manual grading list, only built once there is something to grade.
    if (room.phase === PHASES.HOST_REVIEW || room.phase === PHASES.QUESTION_RESULTS) {
      live.reviewItems = Object.entries(question.guessAssignments)
        .map(([guesserId, drawerId]) => {
          const guess = question.guesses[guesserId];
          const drawing = question.drawings[drawerId];
          return {
            guesserId,
            guesserName: nameOf(room, guesserId),
            drawerId,
            drawerName: nameOf(room, drawerId),
            word: question.words[drawerId] || '',
            imageData: drawing ? drawing.imageData : null,
            guess: guess ? guess.guess : '',
            hasGuess: Boolean(guess),
            correct: guess ? guess.correct : null,
            pointsAwarded: guess ? guess.pointsAwarded : 0,
          };
        })
        .sort((a, b) => a.guesserName.localeCompare(b.guesserName));

      live.ungradedCount = live.reviewItems.filter(
        (item) => item.hasGuess && item.correct === null
      ).length;
    }
  } else {
    live.submittedCount = Object.keys(question.answers).length;
    live.submissionStatus = players.map((p) => {
      const answer = question.answers[p.id];
      return {
        id: p.id,
        name: p.name,
        connected: p.connected,
        hasAnswer: Boolean(answer),
        // Only reveal what people actually wrote once the question is closed.
        // (Still hidden during STEAL: the results reveal comes after it.)
        answerText:
          answer && room.phase === PHASES.QUESTION_RESULTS
            ? describeAnswerValue(question, answer.value)
            : null,
        correct: answer && room.phase === PHASES.QUESTION_RESULTS ? answer.correct : null,
        pointsAwarded: answer && room.phase === PHASES.QUESTION_RESULTS ? answer.pointsAwarded : 0,
      };
    });

    // 4x4 grids: the host's grading cards, one per player who filled one in.
    if (
      question.type === QUESTION_TYPES.GRID &&
      (room.phase === PHASES.HOST_REVIEW || room.phase === PHASES.QUESTION_RESULTS)
    ) {
      live.gridReviews = Object.entries(question.answers)
        .map(([playerId, answer]) =>
          Object.assign(
            { playerId, playerName: nameOf(room, playerId) },
            gridAnswerView(question, answer)
          )
        )
        .sort((a, b) => a.playerName.localeCompare(b.playerName));
    }
  }

  live.playerCount = players.length;
  snapshot.live = live;
  return snapshot;
}

function nameOf(room, playerId) {
  const player = room.players[playerId];
  return player ? player.name : '(left the game)';
}

// ---------------------------------------------------------------------------
// PLAYER view
// ---------------------------------------------------------------------------

function playerSnapshot(room, playerId) {
  const snapshot = baseSnapshot(room);
  snapshot.role = 'player';

  const me = room.players[playerId];
  snapshot.you = me
    ? { id: me.id, name: me.name, score: me.score }
    : { id: playerId, name: '', score: 0 };

  // The host's most recent manual change to THIS player's points, so their
  // client can show "The host gave you +50 points". `id` lets the client tell
  // a new adjustment from one it has already shown.
  const mine = (room.adjustments || []).filter((a) => a.playerId === playerId);
  const latest = mine[mine.length - 1];
  snapshot.lastAdjustment = latest ? { id: latest.id, amount: latest.amount } : null;

  const question = roomModel.currentQuestion(room);
  snapshot.question = null;
  snapshot.yourAnswer = null;
  snapshot.guessTask = null;
  snapshot.result = null;

  if (!question || room.phase === PHASES.LOBBY || room.phase === PHASES.FINISHED) {
    return snapshot;
  }

  const def = QUESTION_TYPE_DEFS[question.type] || {};
  const isOver = room.phase === PHASES.QUESTION_RESULTS;

  snapshot.question = {
    id: question.id,
    index: question.index,
    type: question.type,
    prompt: question.prompt,
    timeLimitSeconds: question.timeLimitSeconds,
    endsAt: question.endsAt,
    answerKind: def.answerKind,
    // Options WITHOUT the `correct` flags -- that would be the whole answer.
    options: (question.options || []).map((o) => ({ id: o.id, text: o.text })),
    allowMultiple: Boolean(question.allowMultiple),
    // Drawing questions: this player's own secret word.
    yourWord: question.type === QUESTION_TYPES.DRAWING ? question.words[playerId] || null : null,
    // Grid questions: labels + points per cell (the host's ticks are NOT
    // included here -- they only arrive with the results).
    grid: gridInfo(question),
  };

  const myAnswer = question.answers[playerId];
  if (myAnswer) snapshot.yourAnswer = myAnswer.value;
  snapshot.yourDrawingSubmitted = Boolean(question.drawings[playerId]);

  // --- the guessing phase: hand this player exactly one drawing, never theirs
  if (room.phase === PHASES.DRAWING_GUESSING) {
    const drawerId = question.guessAssignments[playerId];
    const drawing = drawerId ? question.drawings[drawerId] : null;
    const myGuess = question.guesses[playerId];
    snapshot.guessTask = {
      questionId: question.id,
      // Note: no drawerId and no word -- the guesser must not know either.
      imageData: drawing ? drawing.imageData : null,
      guessEndsAt: question.guessEndsAt,
      yourGuess: myGuess ? myGuess.guess : '',
      hasDrawingToGuess: Boolean(drawing),
    };
  }

  // --- steal: everyone sees who is choosing / what happened; only the winner
  // gets the target list (computed live, so a target who disconnects drops off)
  snapshot.steal = stealSummary(room, question);
  snapshot.stealChoice = null;
  const steal = question.steal;
  if (
    room.phase === PHASES.STEAL &&
    steal &&
    steal.status === 'choosing' &&
    steal.winnerId === playerId
  ) {
    snapshot.stealChoice = {
      questionId: question.id,
      endsAt: steal.endsAt,
      amount: scoring.stealAmountFor(question),
      targets: stealRules.eligibleTargets(room, playerId).map((p) => ({
        id: p.id,
        name: p.name,
        score: p.score,
      })),
    };
  }

  // --- results: tell this player how THEY did, and nothing about anyone else
  if (isOver) {
    if (question.type === QUESTION_TYPES.DRAWING) {
      snapshot.result = drawingResultFor(room, question, playerId);
    } else if (question.type === QUESTION_TYPES.GRID) {
      snapshot.result = gridResultFor(question, playerId);
    } else {
      snapshot.result = autoResultFor(room, question, playerId);
    }
    snapshot.result.totalScore = snapshot.you.score;
    snapshot.scoreboard = scoring.rankPlayers(publicPlayers(room));
  }

  return snapshot;
}

/** A player's own grid back, with the host's ticks and their points. */
function gridResultFor(question, playerId) {
  const answer = question.answers[playerId];
  const view = answer ? gridAnswerView(question, answer) : null;
  return Object.assign(
    {
      kind: 'grid',
      answered: Boolean(answer && answer.value && answer.value.some(Boolean)),
      correct: Boolean(answer && answer.correct),
      pointsAwarded: view ? view.pointsAwarded : 0,
      grid: gridInfo(question),
    },
    view || { cells: [], marks: [], correctCount: 0, pointsOverride: null }
  );
}

function autoResultFor(room, question, playerId) {
  const answer = question.answers[playerId];
  return {
    kind: 'auto',
    answered: Boolean(answer),
    correct: answer ? answer.correct : false,
    yourAnswerText: answer ? describeAnswerValue(question, answer.value) : '',
    correctAnswerText: describeCorrectAnswer(question),
    pointsAwarded: answer ? answer.pointsAwarded : 0,
  };
}

/**
 * Drawing results show a player two things:
 *   1. the drawing THEY guessed at, with the word it was supposed to be and the
 *      host's verdict on their guess
 *   2. how their own drawing fared -- what other people guessed it was
 */
function drawingResultFor(room, question, playerId) {
  const drawerId = question.guessAssignments[playerId];
  const myGuess = question.guesses[playerId];
  const drawing = drawerId ? question.drawings[drawerId] : null;

  const guessesAboutMyDrawing = Object.entries(question.guessAssignments)
    .filter(([guesserId, targetId]) => targetId === playerId && guesserId !== playerId)
    .map(([guesserId]) => {
      const guess = question.guesses[guesserId];
      return {
        guesserName: nameOf(room, guesserId),
        guess: guess ? guess.guess : '',
        correct: guess ? guess.correct : false,
      };
    });

  return {
    kind: 'drawing',
    answered: Boolean(myGuess),
    correct: myGuess ? myGuess.correct : false,
    pointsAwarded: myGuess ? myGuess.pointsAwarded : 0,
    // What this player guessed at.
    guessed: drawerId
      ? {
          imageData: drawing ? drawing.imageData : null,
          word: question.words[drawerId] || '',
          drawerName: nameOf(room, drawerId),
          yourGuess: myGuess ? myGuess.guess : '',
        }
      : null,
    // What this player drew, and what others made of it.
    yours: {
      word: question.words[playerId] || '',
      imageData: question.drawings[playerId] ? question.drawings[playerId].imageData : null,
      guesses: guessesAboutMyDrawing,
    },
  };
}

// ---------------------------------------------------------------------------
// emitting
// ---------------------------------------------------------------------------

/**
 * Build the right snapshot for whoever is on the other end of `socket`.
 * `socket.data` is set by the connection handler ({ clientId, roomCode, role }).
 */
function snapshotForSocket(room, socket) {
  return socket.data.role === 'host'
    ? hostSnapshot(room)
    : playerSnapshot(room, socket.data.clientId);
}

/** Send one socket a fresh snapshot. */
function sendSnapshot(socket, room) {
  socket.emit(EVENTS.ROOM_SYNC, snapshotForSocket(room, socket));
}

/**
 * Send everyone in the room their own snapshot.
 *
 * Each recipient gets different data, so this cannot be a single Socket.io
 * room broadcast -- we iterate the room's sockets instead. Fine for one Node
 * process; with several processes you would need a Redis adapter and a
 * different fan-out strategy (see server/state/store.js).
 */
function broadcastRoom(io, room) {
  for (const socket of io.sockets.sockets.values()) {
    if (socket.data && socket.data.roomCode === room.code) {
      sendSnapshot(socket, room);
    }
  }
}

/** Convenience wrapper for the ERROR_MESSAGE event. */
function sendError(socket, error) {
  socket.emit(EVENTS.ERROR_MESSAGE, {
    code: (error && error.code) || 'error',
    message: (error && error.message) || 'Something went wrong.',
  });
}

module.exports = {
  hostSnapshot,
  playerSnapshot,
  snapshotForSocket,
  sendSnapshot,
  broadcastRoom,
  sendError,
};
