/**
 * server/state/gameState.js
 * =============================================================================
 * THE GAME STATE MODULE. Every mutation of every room happens here.
 * =============================================================================
 *
 * If you are looking for "where does the game actually happen", it is this file.
 * The socket handlers in server/sockets/ do nothing but validate that a message
 * came from the right person and then call a function here; rendering lives
 * entirely in the browser. That means:
 *
 *   - the rules of the game are testable without any sockets
 *   - persistence is swappable (this file is the only user of state/store.js)
 *   - nothing can change a score except the functions below
 *
 * CONVENTIONS
 *   - Every mutating function returns `{ ok: true, ...extra }` or
 *     `{ ok: false, error: { code, message } }`. The message is safe to show a
 *     user. Handlers relay it verbatim.
 *   - After mutating, every function calls `changed(room)`, which persists the
 *     room and emits `events.emit('roomChanged', room)`. The sockets layer
 *     listens for that and broadcasts a fresh snapshot -- so no mutation can
 *     ever forget to notify clients.
 *   - Scores are DERIVED, never incremented: points are recorded on the
 *     individual answer/guess and `recomputeScores` sums them. This is what
 *     makes it safe for a host to change their mind while grading a drawing.
 *   - Countdowns are server-authoritative. A question carries an absolute
 *     `endsAt` timestamp; clients only render the remaining time. A client that
 *     reconnects mid-question therefore lands on the right countdown, and a
 *     client with a wrong system clock cannot cheat the deadline.
 */

const EventEmitter = require('events');

const config = require('../config');
const store = require('./store');
const roomModel = require('./room');
const PHASES = require('../../shared/gamePhases');
const { QUESTION_TYPES, QUESTION_TYPE_DEFS } = require('../../shared/questionTypes');
const { LIMITS, cleanText, normalizeRoomCode } = require('../../shared/text');
const { generateRoomCode } = require('../game/roomCodes');
const { gradeAnswer } = require('../game/grading');
const scoring = require('../game/scoring');
const stealRules = require('../game/steal');
const { assignWords, assignGuesses } = require('../game/drawingRounds');

/**
 * `roomChanged` (room)   -> broadcast a new snapshot
 * `roomClosed`  ({code}) -> tell anyone still listening the room is gone
 */
const events = new EventEmitter();

/**
 * Pending countdown timers, keyed by room code. Deliberately NOT stored on the
 * room object: a Timeout is not serialisable, and a room must stay a plain
 * data object so it can be written to a database as-is.
 * @type {Map<string, NodeJS.Timeout>}
 */
const timers = new Map();

// ---------------------------------------------------------------------------
// internals
// ---------------------------------------------------------------------------

function fail(code, message) {
  return { ok: false, error: { code, message } };
}

/** Persist + notify. Call after every mutation. */
function changed(room) {
  store.save(room);
  events.emit('roomChanged', room);
  return room;
}

function clearRoomTimer(code) {
  const timer = timers.get(code);
  if (timer) {
    clearTimeout(timer);
    timers.delete(code);
  }
}

/** Replace the room's pending timer. `runAt` is an absolute epoch-ms deadline. */
function scheduleRoomTimer(code, runAt, fn) {
  clearRoomTimer(code);
  const delay = Math.max(0, runAt - Date.now());
  const timer = setTimeout(() => {
    timers.delete(code);
    // A room can disappear (or be advanced by the host) before its timer fires.
    if (!store.has(code)) return;
    try {
      fn();
    } catch (err) {
      console.error(`[gameState] timer for room ${code} failed:`, err);
    }
  }, delay);
  // Don't let a pending countdown keep the process alive on shutdown.
  if (typeof timer.unref === 'function') timer.unref();
  timers.set(code, timer);
}

/**
 * Recompute every player's score from the points recorded on their answers and
 * guesses. Cheap (rooms are small) and immune to double-counting.
 */
function recomputeScores(room) {
  for (const player of roomModel.playerList(room)) player.score = 0;

  // Host's manual adjustments, replayed in time order between the questions
  // they were made between (they can affect how much a later steal takes).
  // Rooms created before this feature have no `adjustments` array.
  const adjustments = room.adjustments || [];
  let nextAdjustment = 0;
  function applyAdjustmentsUpTo(questionCount) {
    while (
      nextAdjustment < adjustments.length &&
      adjustments[nextAdjustment].afterQuestions <= questionCount
    ) {
      const adjustment = adjustments[nextAdjustment];
      const player = room.players[adjustment.playerId];
      // Same floor as steals: a score never goes below 0.
      if (player) player.score = Math.max(0, player.score + adjustment.amount);
      nextAdjustment += 1;
    }
  }

  room.questions.forEach((question, index) => {
    applyAdjustmentsUpTo(index);
    for (const [playerId, answer] of Object.entries(question.answers)) {
      const player = room.players[playerId];
      if (player) player.score += answer.pointsAwarded || 0;
    }
    // Drawing questions award points to the GUESSER, not the drawer.
    for (const [guesserId, guess] of Object.entries(question.guesses)) {
      const player = room.players[guesserId];
      if (player) player.score += guess.pointsAwarded || 0;
    }
    // A steal is a transfer recorded on its question, replayed in question
    // order so it applies to the scores as they stood at that moment. The
    // recorded amount was already clamped when the steal happened; clamping
    // again here just guarantees no score can ever go negative.
    const steal = question.steal;
    if (steal && steal.outcome === 'stole') {
      const winner = room.players[steal.winnerId];
      const target = room.players[steal.targetId];
      if (winner && target) {
        const taken = scoring.clampSteal(steal.amount, target.score);
        target.score -= taken;
        winner.score += taken;
      }
    }
  });
  applyAdjustmentsUpTo(room.questions.length);
}

/** Make a display name unique within the room by suffixing " (2)", " (3)", ... */
function uniqueName(room, name, ownId) {
  const taken = new Set(
    roomModel
      .playerList(room)
      .filter((p) => p.id !== ownId)
      .map((p) => p.name.toLowerCase())
  );
  if (!taken.has(name.toLowerCase())) return name;
  for (let n = 2; n < 100; n += 1) {
    const candidate = `${name} (${n})`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return name;
}

// ---------------------------------------------------------------------------
// rooms: create / look up / sessions
// ---------------------------------------------------------------------------

/**
 * Create a room hosted by `hostClientId`.
 * @returns {{ok: true, room: object}|{ok: false, error: object}}
 */
function createRoom({ hostClientId, joinUrl, qrDataUrl }) {
  if (!hostClientId) return fail('bad_request', 'Missing client id.');
  let code;
  try {
    code = generateRoomCode((candidate) => store.has(candidate));
  } catch (err) {
    console.error('[gameState]', err);
    return fail('no_room_codes', 'Could not create a room right now. Try again.');
  }
  const room = roomModel.createRoom({ code, hostClientId, joinUrl, qrDataUrl });
  changed(room);
  return { ok: true, room };
}

/**
 * Attach the join URL and QR code to a room. Separate from createRoom because
 * building the link needs the room code (and rendering the QR is async), so it
 * necessarily happens a moment later.
 */
function setJoinLink(room, { joinUrl, qrDataUrl }) {
  room.joinUrl = joinUrl;
  room.qrDataUrl = qrDataUrl;
  changed(room);
  return { ok: true };
}

/** @returns {object|null} room by (any-case) code. */
function getRoom(code) {
  return store.get(normalizeRoomCode(code));
}

/**
 * Try to put a returning client back where they were.
 * Called on every socket connect that presents a stored session.
 *
 * @returns {{ok: true, room, role}|{ok: false, error}}
 */
function restoreSession({ clientId, roomCode, role }) {
  const room = getRoom(roomCode);
  if (!room) return fail('room_not_found', 'That room no longer exists.');

  if (role === 'host') {
    if (room.hostClientId !== clientId) {
      return fail('not_host', 'You are not the host of that room.');
    }
    room.hostConnected = true;
    room.hostLastSeenAt = Date.now();
    changed(room);
    return { ok: true, room, role: 'host' };
  }

  const player = room.players[clientId];
  if (!player) {
    return fail('player_not_found', 'You are not in that room any more.');
  }
  player.connected = true;
  player.lastSeenAt = Date.now();
  changed(room);
  return { ok: true, room, role: 'player' };
}

/** Mark the host present/absent. The room survives either way. */
function setHostConnected(room, connected) {
  room.hostConnected = Boolean(connected);
  room.hostLastSeenAt = Date.now();
  return changed(room);
}

/** Mark a player present/absent. Their name and score are kept. */
function setPlayerConnected(room, playerId, connected) {
  const player = room.players[playerId];
  if (!player) return room;
  player.connected = Boolean(connected);
  player.lastSeenAt = Date.now();

  // The steal winner leaving forfeits the steal, so the game isn't stuck
  // waiting out the timer for someone who isn't there.
  if (!player.connected && room.phase === PHASES.STEAL) {
    const question = roomModel.currentQuestion(room);
    if (question && question.steal && question.steal.winnerId === playerId) {
      resolveSteal(room, question, { outcome: 'disconnected' });
      return room;
    }
  }
  return changed(room);
}

/**
 * Add a player, or rename/reattach an existing one (the reconnect path).
 * @returns {{ok: true, player: object}|{ok: false, error: object}}
 */
function addPlayer(room, { playerId, name }) {
  if (!playerId) return fail('bad_request', 'Missing client id.');

  const cleaned = cleanText(name, LIMITS.DISPLAY_NAME_MAX);
  if (!cleaned) return fail('bad_name', 'Please enter a display name.');

  const existing = room.players[playerId];
  if (!existing && room.phase === PHASES.FINISHED) {
    return fail('quiz_over', 'That quiz has already finished.');
  }
  if (!existing && room.phase !== PHASES.LOBBY && !config.ALLOW_LATE_JOIN) {
    return fail('quiz_started', 'That quiz has already started.');
  }

  if (existing) {
    existing.name = uniqueName(room, cleaned, playerId);
    existing.connected = true;
    existing.lastSeenAt = Date.now();
    changed(room);
    return { ok: true, player: existing };
  }

  const player = roomModel.createPlayer({
    id: playerId,
    name: uniqueName(room, cleaned, playerId),
  });
  room.players[playerId] = player;
  room.playerOrder.push(playerId);

  // A late joiner who walks into a live drawing round still needs a word.
  const question = roomModel.currentQuestion(room);
  if (
    room.phase === PHASES.QUESTION_ACTIVE &&
    question &&
    question.type === QUESTION_TYPES.DRAWING &&
    !question.words[playerId]
  ) {
    Object.assign(question.words, assignWords([playerId]));
  }

  changed(room);
  return { ok: true, player };
}

// ---------------------------------------------------------------------------
// question lifecycle
// ---------------------------------------------------------------------------

/**
 * Start a new question. `draft` must already have passed
 * validateQuestionDraft() in shared/questionTypes.js.
 *
 * @returns {{ok: true, question: object}|{ok: false, error: object}}
 */
function startQuestion(room, draft) {
  if (room.phase !== PHASES.LOBBY && room.phase !== PHASES.QUESTION_RESULTS) {
    return fail('bad_phase', 'Finish the current question first.');
  }

  const question = roomModel.createQuestion({
    draft,
    index: room.questions.length,
  });
  const now = Date.now();
  question.startedAt = now;
  question.endsAt = now + question.timeLimitSeconds * 1000;

  if (question.type === QUESTION_TYPES.DRAWING) {
    // Everyone known to the room gets a word, including players who happen to
    // be mid-reconnect, so their word is waiting for them when they return.
    question.words = assignWords(roomModel.playerIds(room));
  }

  room.questions.push(question);
  room.currentQuestionIndex = question.index;
  room.phase = PHASES.QUESTION_ACTIVE;

  // Auto-lock when time runs out. The grace period means an answer that was
  // sent while the client still showed >0 seconds is not lost to latency.
  scheduleRoomTimer(room.code, question.endsAt + config.ANSWER_GRACE_MS, () => {
    const fresh = store.get(room.code);
    if (fresh && fresh.phase === PHASES.QUESTION_ACTIVE) {
      lockQuestion(fresh, { auto: true });
    }
  });

  changed(room);
  return { ok: true, question };
}

/**
 * Close answering, either because the host said so or because time ran out.
 * Auto-graded types are graded immediately and jump to results; drawing
 * questions move on to the guessing phase.
 */
function lockQuestion(room, { auto = false } = {}) {
  if (room.phase !== PHASES.QUESTION_ACTIVE) {
    return fail('bad_phase', 'No question is open.');
  }
  const question = roomModel.currentQuestion(room);
  if (!question) return fail('no_question', 'No question is open.');

  clearRoomTimer(room.code);
  question.lockedAt = Date.now();
  question.lockedAutomatically = auto;

  const def = QUESTION_TYPE_DEFS[question.type];

  if (def && def.hasGuessPhase) {
    const drawerIds = Object.keys(question.drawings);
    if (drawerIds.length === 0) {
      // Nobody drew anything -- there is nothing to guess or grade.
      return finishQuestion(room, question);
    }

    question.guessAssignments = assignGuesses(drawerIds, roomModel.playerIds(room));

    if (Object.keys(question.guessAssignments).length === 0) {
      // Only possible with a single participant: they can't guess their own
      // drawing, so skip straight to the host's review screen.
      room.phase = PHASES.HOST_REVIEW;
      changed(room);
      return { ok: true, phase: room.phase };
    }

    room.phase = PHASES.DRAWING_GUESSING;
    question.guessEndsAt = Date.now() + question.guessTimeLimitSeconds * 1000;
    scheduleRoomTimer(
      room.code,
      question.guessEndsAt + config.ANSWER_GRACE_MS,
      () => {
        const fresh = store.get(room.code);
        if (fresh && fresh.phase === PHASES.DRAWING_GUESSING) lockGuessing(fresh);
      }
    );
    changed(room);
    return { ok: true, phase: room.phase };
  }

  // Host-graded answers (4x4 grids): straight to the host's review screen.
  // Every cell starts unmarked (= not correct, 0 points) until the host ticks it.
  if (def && !def.autoGraded) {
    if (Object.keys(question.answers).length === 0) {
      // Nobody filled anything in -- nothing to grade.
      return finishQuestion(room, question);
    }
    for (const answer of Object.values(question.answers)) {
      answer.marks = new Array(LIMITS.GRID_SIZE * LIMITS.GRID_SIZE).fill(false);
      answer.pointsOverride = null;
      answer.pointsAwarded = 0;
      answer.correct = null;
    }
    room.phase = PHASES.HOST_REVIEW;
    recomputeScores(room);
    changed(room);
    return { ok: true, phase: room.phase };
  }

  // Auto-graded: grade every submitted answer, then show results.
  for (const [playerId, answer] of Object.entries(question.answers)) {
    const player = room.players[playerId];
    const isCorrect = gradeAnswer(question, answer.value) === true;
    answer.correct = isCorrect;
    answer.pointsAwarded = scoring.scoreAnswer({
      question,
      answer,
      isCorrect,
      player,
      room,
    });
  }
  recomputeScores(room);

  const stealStarted = maybeStartSteal(room, question);
  if (stealStarted) return stealStarted;
  return finishQuestion(room, question);
}

// ---------------------------------------------------------------------------
// steal phase
// ---------------------------------------------------------------------------

/**
 * Enter the STEAL phase if this question allows it, someone answered correctly
 * first, that player is still here, and there is at least one valid target.
 * Otherwise do nothing (the caller goes straight to results).
 *
 * @returns {{ok: true, phase: string}|null}
 */
function maybeStartSteal(room, question) {
  if (!stealRules.isStealEnabled(question)) return null;

  const winnerId = stealRules.findWinnerId(room, question);
  if (!winnerId) return null;
  // A winner who already left can't choose; same outcome as "no steal".
  if (!room.players[winnerId].connected) return null;
  if (stealRules.eligibleTargets(room, winnerId).length === 0) return null;

  const endsAt = Date.now() + config.STEAL_TIME_LIMIT_SECONDS * 1000;
  question.steal = {
    winnerId,
    endsAt,
    status: 'choosing',
    outcome: null,
    targetId: null,
    amount: 0,
    resolvedAt: null,
  };
  room.phase = PHASES.STEAL;

  // Same latency grace as every other deadline: a choice the winner made with
  // time still showing on their screen is honoured.
  scheduleRoomTimer(room.code, endsAt + config.ANSWER_GRACE_MS, () => {
    const fresh = store.get(room.code);
    if (!fresh || fresh.phase !== PHASES.STEAL) return;
    const current = roomModel.currentQuestion(fresh);
    if (current && current.id === question.id) {
      resolveSteal(fresh, current, { outcome: 'timeout' });
    }
  });

  changed(room);
  return { ok: true, phase: room.phase };
}

/**
 * The winner's choice. `targetId` null/empty means "don't steal".
 * Every check here is server-side; the client's target list is only a hint.
 */
function submitStealChoice(room, playerId, { questionId, targetId }) {
  if (room.phase !== PHASES.STEAL) {
    return fail('bad_phase', 'There is nothing to steal right now.');
  }
  const question = roomModel.currentQuestion(room);
  if (!question || question.id !== questionId) {
    return fail('stale_question', 'That steal is no longer open.');
  }
  const steal = question.steal;
  if (!stealRules.isStealEnabled(question) || !steal) {
    return fail('steal_disabled', 'Stealing is not enabled for this question.');
  }
  if (steal.status !== 'choosing') {
    return fail('steal_done', 'The steal has already been decided.');
  }
  if (steal.winnerId !== playerId) {
    return fail('not_winner', 'Only the winner of this question can steal.');
  }
  if (!withinDeadline(steal.endsAt)) {
    return fail('too_late', "Time's up -- no steal this round.");
  }

  if (targetId == null || targetId === '') {
    return resolveSteal(room, question, { outcome: 'skipped' });
  }

  const valid = stealRules
    .eligibleTargets(room, playerId)
    .some((p) => p.id === String(targetId));
  if (!valid) {
    return fail('bad_target', "You can't steal from that player.");
  }
  return resolveSteal(room, question, { outcome: 'stole', targetId: String(targetId) });
}

/**
 * Settle the steal exactly once and move on to results. Every exit from the
 * STEAL phase goes through here, and the `status` check makes it idempotent:
 * a choice racing the timeout (or a disconnect) can only ever apply once.
 */
function resolveSteal(room, question, { outcome, targetId = null }) {
  const steal = question.steal;
  if (!steal || steal.status !== 'choosing') {
    return fail('steal_done', 'The steal has already been decided.');
  }
  clearRoomTimer(room.code);

  steal.status = 'resolved';
  steal.outcome = outcome;
  steal.resolvedAt = Date.now();
  steal.targetId = outcome === 'stole' ? targetId : null;
  steal.amount = 0;

  if (outcome === 'stole') {
    const target = room.players[targetId];
    // Clamp against the target's score right now: never take more than they
    // have, and the winner only gains what was actually taken.
    steal.amount = scoring.clampSteal(
      scoring.stealAmountFor(question),
      target ? target.score : 0
    );
  }

  recomputeScores(room);
  return finishQuestion(room, question);
}

/** Close the guessing window and hand over to the host for manual grading. */
function lockGuessing(room) {
  if (room.phase !== PHASES.DRAWING_GUESSING) {
    return fail('bad_phase', 'Guessing is not open.');
  }
  clearRoomTimer(room.code);
  room.phase = PHASES.HOST_REVIEW;
  changed(room);
  return { ok: true, phase: room.phase };
}

/**
 * Host marks one drawing guess correct/incorrect (optionally with a custom
 * point value). Re-grading is allowed -- scores are recomputed from scratch.
 */
function gradeGuess(room, { guesserId, correct, points }) {
  if (room.phase !== PHASES.HOST_REVIEW && room.phase !== PHASES.QUESTION_RESULTS) {
    return fail('bad_phase', 'There is nothing to grade right now.');
  }
  const question = roomModel.currentQuestion(room);
  if (!question) return fail('no_question', 'There is nothing to grade right now.');

  const guess = question.guesses[guesserId];
  if (!guess) return fail('no_guess', 'That player did not submit a guess.');

  const grade = {
    correct: Boolean(correct),
    points: points == null || points === '' ? undefined : Number(points),
  };
  guess.correct = grade.correct;
  guess.pointsAwarded = scoring.scoreManualGrade({ question, grade });
  guess.gradedAt = Date.now();

  recomputeScores(room);
  changed(room);
  return { ok: true };
}

/** Host finished reviewing -> reveal per-question results to everyone. */
function revealResults(room) {
  if (room.phase !== PHASES.HOST_REVIEW) {
    return fail('bad_phase', 'Nothing to reveal right now.');
  }
  const question = roomModel.currentQuestion(room);
  if (!question) return fail('no_question', 'Nothing to reveal right now.');

  // Anything the host skipped counts as incorrect, so every player still gets
  // a definite yes/no on their screen rather than a blank result.
  for (const guess of Object.values(question.guesses)) {
    if (guess.correct === null) {
      guess.correct = false;
      guess.pointsAwarded = 0;
    }
  }
  // Grids: unticked cells simply stay "not correct"; settle the summary flag.
  if (question.type === QUESTION_TYPES.GRID) {
    for (const answer of Object.values(question.answers)) finalizeGridAnswer(question, answer);
  }
  recomputeScores(room);
  return finishQuestion(room, question);
}

// ---------------------------------------------------------------------------
// 4x4 grid grading (host)
// ---------------------------------------------------------------------------

/** Recompute one grid answer's points + summary flag from its marks/override. */
function finalizeGridAnswer(question, answer) {
  const marks = Array.isArray(answer.marks) ? answer.marks : [];
  answer.pointsAwarded = scoring.scoreGrid({
    question,
    marks,
    override: answer.pointsOverride,
  });
  // "Correct" for the summary = at least one correct cell (or bonus points).
  answer.correct = marks.some(Boolean) || answer.pointsAwarded > 0;
}

/**
 * Host grades one player's grid. The client always sends the COMPLETE set of
 * 16 marks (not a toggle), so a double tap or a re-sent message can't flip a
 * cell the wrong way. `points`: a number overrides the total; null/'' clears
 * the override (back to correct cells x points per cell); omitted = keep.
 * Allowed during review and again on the results screen (re-grading
 * recomputes scores from scratch, like drawing grades).
 */
function gradeGrid(room, { playerId, marks, points }) {
  if (room.phase !== PHASES.HOST_REVIEW && room.phase !== PHASES.QUESTION_RESULTS) {
    return fail('bad_phase', 'There is nothing to grade right now.');
  }
  const question = roomModel.currentQuestion(room);
  if (!question || question.type !== QUESTION_TYPES.GRID) {
    return fail('wrong_type', 'This question is not a grid.');
  }
  const answer = question.answers[playerId];
  if (!answer) return fail('no_answer', 'That player did not fill in the grid.');

  const cellCount = LIMITS.GRID_SIZE * LIMITS.GRID_SIZE;
  if (!Array.isArray(marks) || marks.length !== cellCount) {
    return fail('bad_marks', 'Could not read those marks.');
  }
  const cells = Array.isArray(answer.value) ? answer.value : [];
  // An empty cell can't be correct, whatever the client says.
  answer.marks = marks.map((mark, i) => mark === true && Boolean(cells[i]));

  if (points === null || points === '') {
    answer.pointsOverride = null;
  } else if (points !== undefined) {
    const n = Number(points);
    if (!Number.isInteger(n) || n < 0 || n > LIMITS.SCORE_ADJUST_MAX) {
      return fail('bad_points', `Points must be a whole number from 0 to ${LIMITS.SCORE_ADJUST_MAX}.`);
    }
    answer.pointsOverride = n;
  }
  answer.gradedAt = Date.now();
  finalizeGridAnswer(question, answer);

  recomputeScores(room);
  changed(room);
  return { ok: true, pointsAwarded: answer.pointsAwarded };
}

/** Shared tail of every "question is over" path. */
function finishQuestion(room, question) {
  clearRoomTimer(room.code);
  question.resultsRevealedAt = Date.now();
  room.phase = PHASES.QUESTION_RESULTS;
  changed(room);
  return { ok: true, phase: room.phase };
}

/** Results -> back to the question builder. */
function nextQuestion(room) {
  if (room.phase !== PHASES.QUESTION_RESULTS) {
    return fail('bad_phase', 'Show the results first.');
  }
  room.phase = PHASES.LOBBY;
  changed(room);
  return { ok: true, phase: room.phase };
}

/** End the quiz and freeze the final leaderboard. */
function endQuiz(room) {
  if (room.phase === PHASES.FINISHED) return { ok: true, phase: room.phase };
  clearRoomTimer(room.code);
  // Ending mid-steal: the steal simply doesn't happen.
  const question = roomModel.currentQuestion(room);
  if (room.phase === PHASES.STEAL && question && question.steal) {
    if (question.steal.status === 'choosing') {
      Object.assign(question.steal, {
        status: 'resolved',
        outcome: 'cancelled',
        resolvedAt: Date.now(),
      });
    }
  }
  recomputeScores(room);
  room.phase = PHASES.FINISHED;
  changed(room);
  return { ok: true, phase: room.phase };
}

// ---------------------------------------------------------------------------
// host: manual score adjustments
// ---------------------------------------------------------------------------

/**
 * The host adds (amount > 0) or removes (amount < 0) points by hand, while
 * choosing the next question. Recorded as an Adjustment (see room.js) and
 * folded in by recomputeScores, like every other source of points. A score
 * never goes below 0: taking 50 from a player on 20 leaves them on 0.
 *
 * @returns {{ok: true, score: number}|{ok: false, error: object}}
 */
function adjustScore(room, { playerId, amount }) {
  if (room.phase !== PHASES.LOBBY) {
    return fail('bad_phase', 'You can change points while choosing the next question.');
  }
  const player = room.players[playerId];
  if (!player) return fail('no_player', 'That player is not in this room.');

  const n = Number(amount);
  if (!Number.isInteger(n) || n === 0) {
    return fail('bad_amount', 'Enter a whole number of points, like 50 or 120.');
  }
  if (Math.abs(n) > LIMITS.SCORE_ADJUST_MAX) {
    return fail('bad_amount', `At most ${LIMITS.SCORE_ADJUST_MAX} points at a time.`);
  }

  if (!Array.isArray(room.adjustments)) room.adjustments = [];
  const last = room.adjustments[room.adjustments.length - 1];
  room.adjustments.push({
    id: last ? last.id + 1 : 1,
    playerId,
    amount: n,
    afterQuestions: room.questions.length,
    at: Date.now(),
  });
  recomputeScores(room);
  changed(room);
  return { ok: true, score: player.score };
}

// ---------------------------------------------------------------------------
// player submissions
// ---------------------------------------------------------------------------

/** Is `question` still accepting submissions (including the latency grace)? */
function withinDeadline(deadline) {
  return Date.now() <= deadline + config.ANSWER_GRACE_MS;
}

/**
 * Submit (or change) an answer to an auto-graded question. Players may keep
 * changing their answer until the question locks; only the last one counts.
 */
function submitAnswer(room, playerId, { questionId, value }) {
  if (room.phase !== PHASES.QUESTION_ACTIVE) {
    return fail('bad_phase', 'Answers are closed.');
  }
  const question = roomModel.currentQuestion(room);
  if (!question || question.id !== questionId) {
    return fail('stale_question', 'That question is no longer open.');
  }
  if (question.type === QUESTION_TYPES.DRAWING) {
    return fail('wrong_type', 'This question expects a drawing.');
  }
  if (!withinDeadline(question.endsAt)) {
    return fail('too_late', "Time's up -- your answer was not counted.");
  }
  if (!room.players[playerId]) return fail('not_in_room', 'You are not in this room.');

  // `submittedAt` (server clock) + `seq` (server arrival order) decide who
  // locked in first for the steal feature -- never anything from the client.
  question.answerSeq = (question.answerSeq || 0) + 1;
  question.answers[playerId] = {
    value: sanitizeAnswerValue(question, value),
    submittedAt: Date.now(),
    seq: question.answerSeq,
    correct: null, // graded when the question locks
    pointsAwarded: 0,
  };
  changed(room);
  return { ok: true };
}

/** Clamp an incoming answer to the shape its question type expects. */
function sanitizeAnswerValue(question, value) {
  if (question.type === QUESTION_TYPES.MULTI_SELECT) {
    const validIds = new Set((question.options || []).map((o) => o.id));
    const list = Array.isArray(value) ? value : [value];
    const selected = list.map((id) => String(id)).filter((id) => validIds.has(id));
    // Single-correct-answer questions must not accept a multi-select payload.
    return question.allowMultiple ? Array.from(new Set(selected)) : selected.slice(0, 1);
  }
  if (question.type === QUESTION_TYPES.GRID) {
    // Always exactly 16 trimmed strings, row by row ('' = empty cell).
    const list = Array.isArray(value) ? value : [];
    const cells = [];
    for (let i = 0; i < LIMITS.GRID_SIZE * LIMITS.GRID_SIZE; i += 1) {
      cells.push(cleanText(list[i], LIMITS.GRID_CELL_MAX));
    }
    return cells;
  }
  return cleanText(value, LIMITS.ANSWER_MAX);
}

/** Submit (or replace) a drawing during the drawing phase. */
function submitDrawing(room, playerId, { questionId, imageData }) {
  if (room.phase !== PHASES.QUESTION_ACTIVE) {
    return fail('bad_phase', 'Drawing is closed.');
  }
  const question = roomModel.currentQuestion(room);
  if (!question || question.id !== questionId) {
    return fail('stale_question', 'That question is no longer open.');
  }
  if (question.type !== QUESTION_TYPES.DRAWING) {
    return fail('wrong_type', 'This question does not expect a drawing.');
  }
  if (!withinDeadline(question.endsAt)) {
    return fail('too_late', "Time's up -- your drawing was not submitted.");
  }
  if (!room.players[playerId]) return fail('not_in_room', 'You are not in this room.');
  if (typeof imageData !== 'string' || !imageData.startsWith('data:image/png;base64,')) {
    return fail('bad_image', 'Could not read that drawing.');
  }
  if (imageData.length > config.MAX_SOCKET_MESSAGE_BYTES) {
    return fail('image_too_large', 'That drawing is too large.');
  }

  question.drawings[playerId] = { imageData, submittedAt: Date.now() };
  changed(room);
  return { ok: true };
}

/** Submit (or change) a guess about someone else's drawing. */
function submitGuess(room, playerId, { questionId, guess }) {
  if (room.phase !== PHASES.DRAWING_GUESSING) {
    return fail('bad_phase', 'Guessing is closed.');
  }
  const question = roomModel.currentQuestion(room);
  if (!question || question.id !== questionId) {
    return fail('stale_question', 'That question is no longer open.');
  }
  if (!question.guessAssignments[playerId]) {
    return fail('no_assignment', 'You have no drawing to guess.');
  }
  if (!withinDeadline(question.guessEndsAt)) {
    return fail('too_late', "Time's up -- your guess was not counted.");
  }

  question.guesses[playerId] = {
    guess: cleanText(guess, LIMITS.ANSWER_MAX),
    submittedAt: Date.now(),
    correct: null, // the host decides
    pointsAwarded: 0,
    gradedAt: null,
  };
  changed(room);
  return { ok: true };
}

// ---------------------------------------------------------------------------
// housekeeping
// ---------------------------------------------------------------------------

/** Delete a room and stop its timers. */
function closeRoom(code) {
  clearRoomTimer(code);
  if (store.remove(code)) events.emit('roomClosed', { code });
}

/**
 * The host shuts the room from the lobby -- e.g. before anyone has played,
 * when there is nothing worth showing a final leaderboard for. Deliberately
 * LOBBY-only: mid-question the right exit is endQuiz, which keeps the scores.
 * Everyone still connected is sent back to the start screen (see the
 * `roomClosed` listener in server/sockets/index.js).
 */
function closeLobby(room) {
  if (room.phase !== PHASES.LOBBY) {
    return fail('bad_phase', 'You can only close the room from the lobby. End the quiz instead.');
  }
  closeRoom(room.code);
  return { ok: true };
}

/**
 * Periodically delete rooms nobody has touched in a while. Without this an
 * abandoned room (and its drawings) would sit in memory until restart.
 * @returns {NodeJS.Timeout} the interval handle, so tests can stop it
 */
function startJanitor() {
  const interval = setInterval(() => {
    const now = Date.now();
    for (const room of store.all()) {
      if (
        roomModel.isAbandoned(room) &&
        now - roomModel.lastActivityAt(room) > config.ROOM_IDLE_TTL_MS
      ) {
        console.log(`[gameState] closing idle room ${room.code}`);
        closeRoom(room.code);
      }
    }
  }, config.ROOM_SWEEP_INTERVAL_MS);
  if (typeof interval.unref === 'function') interval.unref();
  return interval;
}

module.exports = {
  events,
  // rooms & sessions
  createRoom,
  setJoinLink,
  getRoom,
  restoreSession,
  setHostConnected,
  setPlayerConnected,
  addPlayer,
  // question lifecycle
  startQuestion,
  lockQuestion,
  lockGuessing,
  gradeGuess,
  revealResults,
  gradeGrid,
  nextQuestion,
  endQuiz,
  adjustScore,
  // submissions
  submitAnswer,
  submitDrawing,
  submitGuess,
  submitStealChoice,
  // housekeeping
  closeRoom,
  closeLobby,
  startJanitor,
  recomputeScores,
};
