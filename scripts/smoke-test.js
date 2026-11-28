/**
 * scripts/smoke-test.js
 * -----------------------------------------------------------------------------
 * End-to-end check of the socket protocol against a running server, driving a
 * host and two players as real Socket.io clients.
 *
 *   npm start                 # in one terminal
 *   npm run smoke             # in another
 *
 * It covers the paths that are tedious to exercise by hand: every question
 * type, case-insensitive matching, the "never your own drawing" shuffle, manual
 * grading, reconnect for both a player and the host, the auto-lock timer, the
 * steal phase, and the snapshot boundary (asserting that correct answers do
 * NOT reach players).
 *
 * Deliberately dependency-free apart from socket.io-client, and deliberately
 * NOT a unit test suite -- server/state/gameState.js is socket-free precisely so
 * it can be unit tested directly (see test/, `npm test`).
 */

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { io } = require('socket.io-client');

const EVENTS = require('../shared/events');
const PHASES = require('../shared/gamePhases');
const { QUESTION_TYPES } = require('../shared/questionTypes');

const URL = process.env.SMOKE_URL || 'http://localhost:3000';
const TIMEOUT = 8000;

/**
 * Placeholder image blobs. The server only validates the data-URL prefix and
 * the length, so these just need to be distinguishable from each other -- that
 * is what lets us prove a player never receives their own drawing back.
 */
const PNG_A = 'data:image/png;base64,' + 'AAAA'.repeat(16) + 'ALICE';
const PNG_B = 'data:image/png;base64,' + 'BBBB'.repeat(16) + 'BOBBY';

let passed = 0;
function check(label, fn) {
  fn();
  passed += 1;
  console.log(`  ok  ${label}`);
}

// ---------------------------------------------------------------------------
// client harness
// ---------------------------------------------------------------------------

function makeClient(label, clientId) {
  const client = {
    label,
    clientId: clientId || randomUUID(),
    snapshot: null,
    errors: [],
    socket: io(URL, { transports: ['websocket'], forceNew: true }),
  };
  client.socket.on(EVENTS.ROOM_SYNC, (snapshot) => {
    client.snapshot = snapshot;
  });
  client.socket.on(EVENTS.ERROR_MESSAGE, (error) => {
    client.errors.push(error);
  });
  return client;
}

function connected(client) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`${client.label}: could not connect to ${URL}`)),
      TIMEOUT
    );
    client.socket.once('connect', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/** Emit and wait for the server's ack. */
function emit(client, event, payload) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`${client.label}: no ack for ${event}`)),
      TIMEOUT
    );
    client.socket.emit(event, payload || {}, (response) => {
      clearTimeout(timer);
      resolve(response);
    });
  });
}

/** Wait until this client holds a snapshot satisfying `predicate`. */
function waitFor(client, predicate, description, timeout = TIMEOUT) {
  return new Promise((resolve, reject) => {
    if (client.snapshot && predicate(client.snapshot)) return resolve(client.snapshot);

    const timer = setTimeout(() => {
      cleanup();
      reject(
        new Error(
          `${client.label}: timed out waiting for ${description} ` +
            `(last phase: ${client.snapshot ? client.snapshot.phase : 'none'})`
        )
      );
    }, timeout);

    function onSync(snapshot) {
      if (!predicate(snapshot)) return;
      cleanup();
      resolve(snapshot);
    }
    function cleanup() {
      clearTimeout(timer);
      client.socket.off(EVENTS.ROOM_SYNC, onSync);
    }
    client.socket.on(EVENTS.ROOM_SYNC, onSync);
  });
}

const phaseIs = (phase) => (snapshot) => snapshot.phase === phase;

// ---------------------------------------------------------------------------
// the run
// ---------------------------------------------------------------------------

async function main() {
  console.log(`\nsmoke test against ${URL}\n`);

  const host = makeClient('host');
  const alice = makeClient('alice');
  const bob = makeClient('bob');

  await Promise.all([connected(host), connected(alice), connected(bob)]);
  for (const client of [host, alice, bob]) {
    await emit(client, EVENTS.SESSION_HELLO, { clientId: client.clientId });
  }

  // === room creation =======================================================
  console.log('room creation');
  const created = await emit(host, EVENTS.HOST_CREATE_ROOM, { clientId: host.clientId });
  check('host:createRoom acks ok', () => assert.equal(created.ok, true));
  check('room code is letters only', () => assert.match(created.roomCode, /^[a-z]+$/));
  check('join url carries the room code', () =>
    assert.ok(created.joinUrl.includes(`room=${created.roomCode}`)));
  check('QR code is a PNG data url', () =>
    assert.match(created.qrDataUrl, /^data:image\/png;base64,/));
  const roomCode = created.roomCode;

  // === joining ============================================================
  console.log('\njoining');
  const badJoin = await emit(alice, EVENTS.PLAYER_JOIN_ROOM, { roomCode: 'nosuchroom' });
  check('bogus room code is rejected', () => assert.equal(badJoin.ok, false));

  // Mixed case + spaces + hyphen, to prove codes are case-insensitive and
  // letters-only normalisation works.
  const messyCode = roomCode.slice(0, 2).toUpperCase() + '-' + roomCode.slice(2) + ' ';
  const aliceJoin = await emit(alice, EVENTS.PLAYER_JOIN_ROOM, { roomCode: messyCode });
  check('messy-cased room code is accepted', () => {
    assert.equal(aliceJoin.ok, true);
    assert.equal(aliceJoin.roomCode, roomCode);
  });

  await emit(bob, EVENTS.PLAYER_JOIN_ROOM, { roomCode });
  const aliceNamed = await emit(alice, EVENTS.PLAYER_SET_NAME, {
    clientId: alice.clientId,
    name: 'Alice',
  });
  const bobNamed = await emit(bob, EVENTS.PLAYER_SET_NAME, {
    clientId: bob.clientId,
    name: 'Bob',
  });
  check('both players are named', () => {
    assert.equal(aliceNamed.name, 'Alice');
    assert.equal(bobNamed.name, 'Bob');
  });

  await waitFor(host, (s) => s.players.length === 2, 'both players in the lobby');
  check('host sees both players in the waiting room', () => {
    const names = host.snapshot.players.map((p) => p.name).sort();
    assert.deepEqual(names, ['Alice', 'Bob']);
    assert.equal(host.snapshot.phase, PHASES.LOBBY);
  });

  // A player must not be able to drive the host's controls.
  await emit(alice, EVENTS.HOST_LOCK_QUESTION, {});
  check('player cannot use host controls', () => {
    assert.ok(alice.errors.some((e) => e.code === 'not_host'));
    assert.equal(host.snapshot.phase, PHASES.LOBBY);
  });

  // === Q1: single answer ==================================================
  console.log('\nQ1 — single answer');
  const q1 = await emit(host, EVENTS.HOST_CREATE_QUESTION, {
    draft: {
      type: QUESTION_TYPES.SINGLE_ANSWER,
      prompt: 'Capital of France?',
      correctAnswer: 'Paris',
      timeLimitSeconds: 30,
    },
  });
  check('host:createQuestion acks ok', () => assert.equal(q1.ok, true));

  await Promise.all([
    waitFor(alice, phaseIs(PHASES.QUESTION_ACTIVE), 'question 1'),
    waitFor(bob, phaseIs(PHASES.QUESTION_ACTIVE), 'question 1'),
  ]);
  check('players never receive the correct answer', () => {
    assert.equal(alice.snapshot.question.correctAnswer, undefined);
    assert.equal(alice.snapshot.question.correctAnswerText, undefined);
    assert.equal(alice.snapshot.question.prompt, 'Capital of France?');
  });
  check('countdown deadline is an absolute timestamp', () =>
    assert.ok(alice.snapshot.question.endsAt > Date.now()));

  // Lower case on purpose: matching must be case-insensitive.
  await emit(alice, EVENTS.PLAYER_SUBMIT_ANSWER, {
    questionId: alice.snapshot.question.id,
    value: '  paris ',
  });
  await emit(bob, EVENTS.PLAYER_SUBMIT_ANSWER, {
    questionId: bob.snapshot.question.id,
    value: 'London',
  });
  await waitFor(host, (s) => s.live && s.live.submittedCount === 2, 'both answers in');
  check('host tracks answers live without revealing them', () => {
    const row = host.snapshot.live.submissionStatus.find((r) => r.name === 'Alice');
    assert.equal(row.hasAnswer, true);
    assert.equal(row.answerText, null); // withheld until the question closes
  });

  await emit(host, EVENTS.HOST_LOCK_QUESTION, {});
  await Promise.all([
    waitFor(alice, phaseIs(PHASES.QUESTION_RESULTS), 'q1 results'),
    waitFor(bob, phaseIs(PHASES.QUESTION_RESULTS), 'q1 results'),
  ]);
  check('case-insensitive answer scored correct', () => {
    assert.equal(alice.snapshot.result.correct, true);
    assert.equal(alice.snapshot.result.pointsAwarded, 100);
    assert.equal(alice.snapshot.result.totalScore, 100);
  });
  check('wrong answer scores nothing', () => {
    assert.equal(bob.snapshot.result.correct, false);
    assert.equal(bob.snapshot.result.totalScore, 0);
  });
  check('correct answer is revealed after the question closes', () =>
    assert.equal(alice.snapshot.result.correctAnswerText, 'Paris'));

  // === reconnect: player =================================================
  console.log('\nreconnect — player');
  alice.socket.disconnect();
  await waitFor(
    host,
    (s) => s.players.some((p) => p.name === 'Alice' && !p.connected),
    'host sees Alice drop'
  );
  check('dropped player keeps their name and score', () => {
    const row = host.snapshot.players.find((p) => p.name === 'Alice');
    assert.equal(row.score, 100);
  });

  const alice2 = makeClient('alice(reconnected)', alice.clientId);
  await connected(alice2);
  const restored = await emit(alice2, EVENTS.SESSION_HELLO, {
    clientId: alice2.clientId,
    roomCode,
    role: 'player',
  });
  check('session:hello restores the session', () => assert.equal(restored.restored, true));
  await waitFor(alice2, (s) => s.you.name === 'Alice', 'restored snapshot');
  check('reconnected player resumes mid-phase with score intact', () => {
    assert.equal(alice2.snapshot.you.score, 100);
    assert.equal(alice2.snapshot.phase, PHASES.QUESTION_RESULTS);
    assert.equal(alice2.snapshot.result.correct, true);
  });

  // === reconnect: host ===================================================
  console.log('\nreconnect — host');
  host.socket.disconnect();
  await waitFor(bob, (s) => s.hostConnected === false, 'players told the host dropped');
  check('room survives the host leaving', () =>
    assert.equal(bob.snapshot.phase, PHASES.QUESTION_RESULTS));

  const host2 = makeClient('host(reconnected)', host.clientId);
  await connected(host2);
  const hostRestored = await emit(host2, EVENTS.SESSION_HELLO, {
    clientId: host2.clientId,
    roomCode,
    role: 'host',
  });
  check('host session is restored', () => {
    assert.equal(hostRestored.restored, true);
    assert.equal(hostRestored.role, 'host');
  });
  await waitFor(bob, (s) => s.hostConnected === true, 'host is back');
  await waitFor(host2, (s) => s.role === 'host', 'host snapshot');
  check('reconnected host still has the room code and QR', () => {
    assert.equal(host2.snapshot.roomCode, roomCode);
    assert.match(host2.snapshot.qrDataUrl, /^data:image\/png;base64,/);
  });

  // === Q2: multi select ===================================================
  console.log('\nQ2 — options, two correct');
  await emit(host2, EVENTS.HOST_NEXT_QUESTION, {});
  await emit(host2, EVENTS.HOST_CREATE_QUESTION, {
    draft: {
      type: QUESTION_TYPES.MULTI_SELECT,
      prompt: 'Which of these are prime?',
      options: [
        { text: '2', correct: true },
        { text: '4', correct: false },
        { text: '7', correct: true },
      ],
      timeLimitSeconds: 30,
    },
  });
  await Promise.all([
    waitFor(alice2, phaseIs(PHASES.QUESTION_ACTIVE), 'question 2'),
    waitFor(bob, phaseIs(PHASES.QUESTION_ACTIVE), 'question 2'),
  ]);
  check('option correctness flags are stripped for players', () => {
    const options = alice2.snapshot.question.options;
    assert.equal(options.length, 3);
    assert.ok(options.every((o) => o.correct === undefined));
    assert.equal(alice2.snapshot.question.allowMultiple, true);
  });

  await emit(alice2, EVENTS.PLAYER_SUBMIT_ANSWER, {
    questionId: alice2.snapshot.question.id,
    value: ['o1', 'o3'],
  });
  // Only part of the answer -- must not score in v1 (no partial credit).
  await emit(bob, EVENTS.PLAYER_SUBMIT_ANSWER, {
    questionId: bob.snapshot.question.id,
    value: ['o1'],
  });
  await emit(host2, EVENTS.HOST_LOCK_QUESTION, {});
  await Promise.all([
    waitFor(alice2, phaseIs(PHASES.QUESTION_RESULTS), 'q2 results'),
    waitFor(bob, phaseIs(PHASES.QUESTION_RESULTS), 'q2 results'),
  ]);
  check('exact option set scores', () => {
    assert.equal(alice2.snapshot.result.correct, true);
    assert.equal(alice2.snapshot.result.totalScore, 200);
  });
  check('partial option set does not score', () => {
    assert.equal(bob.snapshot.result.correct, false);
    assert.equal(bob.snapshot.result.totalScore, 0);
  });
  check('own answer is echoed back readably', () =>
    assert.equal(alice2.snapshot.result.yourAnswerText, '2, 7'));

  // === Q3: drawing ========================================================
  console.log('\nQ3 — drawing + guess');
  await emit(host2, EVENTS.HOST_NEXT_QUESTION, {});
  await emit(host2, EVENTS.HOST_CREATE_QUESTION, {
    draft: {
      type: QUESTION_TYPES.DRAWING,
      prompt: '',
      timeLimitSeconds: 30,
      guessTimeLimitSeconds: 30,
    },
  });
  await Promise.all([
    waitFor(alice2, phaseIs(PHASES.QUESTION_ACTIVE), 'drawing phase'),
    waitFor(bob, phaseIs(PHASES.QUESTION_ACTIVE), 'drawing phase'),
  ]);
  const aliceWord = alice2.snapshot.question.yourWord;
  const bobWord = bob.snapshot.question.yourWord;
  check('each player gets their own secret word', () => {
    assert.ok(aliceWord && bobWord);
    assert.notEqual(aliceWord, bobWord);
  });

  await emit(alice2, EVENTS.PLAYER_SUBMIT_DRAWING, {
    questionId: alice2.snapshot.question.id,
    imageData: PNG_A,
  });
  await emit(bob, EVENTS.PLAYER_SUBMIT_DRAWING, {
    questionId: bob.snapshot.question.id,
    imageData: PNG_B,
  });
  const rejected = await emit(bob, EVENTS.PLAYER_SUBMIT_DRAWING, {
    questionId: bob.snapshot.question.id,
    imageData: 'not-an-image',
  });
  check('non-image drawing payload is rejected', () => assert.equal(rejected.ok, false));

  await emit(host2, EVENTS.HOST_LOCK_QUESTION, {});
  await Promise.all([
    waitFor(alice2, phaseIs(PHASES.DRAWING_GUESSING), 'guessing phase'),
    waitFor(bob, phaseIs(PHASES.DRAWING_GUESSING), 'guessing phase'),
  ]);
  check('nobody is given their own drawing', () => {
    assert.equal(alice2.snapshot.guessTask.imageData, PNG_B);
    assert.equal(bob.snapshot.guessTask.imageData, PNG_A);
  });
  check('the word behind a drawing is not leaked to the guesser', () => {
    assert.equal(alice2.snapshot.guessTask.word, undefined);
    assert.equal(alice2.snapshot.guessTask.drawerId, undefined);
  });

  await emit(alice2, EVENTS.PLAYER_SUBMIT_GUESS, {
    questionId: alice2.snapshot.guessTask.questionId,
    guess: 'a very good guess',
  });
  await emit(bob, EVENTS.PLAYER_SUBMIT_GUESS, {
    questionId: bob.snapshot.guessTask.questionId,
    guess: 'a wild stab',
  });

  await emit(host2, EVENTS.HOST_LOCK_GUESSING, {});
  await waitFor(host2, phaseIs(PHASES.HOST_REVIEW), 'host review');
  check('host review shows drawing, word and guess together', () => {
    const items = host2.snapshot.live.reviewItems;
    assert.equal(items.length, 2);
    const aliceItem = items.find((i) => i.guesserName === 'Alice');
    assert.equal(aliceItem.guess, 'a very good guess');
    assert.equal(aliceItem.word, bobWord);
    assert.equal(aliceItem.imageData, PNG_B);
    assert.equal(host2.snapshot.live.ungradedCount, 2);
  });

  const aliceId = host2.snapshot.live.reviewItems.find((i) => i.guesserName === 'Alice').guesserId;
  const bobId = host2.snapshot.live.reviewItems.find((i) => i.guesserName === 'Bob').guesserId;
  await emit(host2, EVENTS.HOST_GRADE_GUESS, { guesserId: aliceId, correct: true });
  await emit(host2, EVENTS.HOST_GRADE_GUESS, { guesserId: bobId, correct: true, points: 40 });
  // Host changes their mind -- scores must recompute, not accumulate.
  await emit(host2, EVENTS.HOST_GRADE_GUESS, { guesserId: bobId, correct: false });
  await waitFor(host2, (s) => s.live.ungradedCount === 0, 'all graded');

  await emit(host2, EVENTS.HOST_REVEAL_RESULTS, {});
  await Promise.all([
    waitFor(alice2, phaseIs(PHASES.QUESTION_RESULTS), 'q3 results'),
    waitFor(bob, phaseIs(PHASES.QUESTION_RESULTS), 'q3 results'),
  ]);
  check('manual grade awards points to the guesser', () => {
    assert.equal(alice2.snapshot.result.kind, 'drawing');
    assert.equal(alice2.snapshot.result.correct, true);
    assert.equal(alice2.snapshot.result.pointsAwarded, 100);
    assert.equal(alice2.snapshot.result.totalScore, 300);
  });
  check('re-grading recomputes rather than accumulating', () => {
    assert.equal(bob.snapshot.result.correct, false);
    assert.equal(bob.snapshot.result.totalScore, 0);
  });
  check('drawing feedback shows the drawing, the word and the guess', () => {
    assert.equal(alice2.snapshot.result.guessed.word, bobWord);
    assert.equal(alice2.snapshot.result.guessed.imageData, PNG_B);
    assert.equal(alice2.snapshot.result.guessed.yourGuess, 'a very good guess');
  });
  check('players also see how their own drawing was read', () => {
    assert.equal(alice2.snapshot.result.yours.word, aliceWord);
    assert.equal(alice2.snapshot.result.yours.imageData, PNG_A);
    assert.equal(alice2.snapshot.result.yours.guesses[0].guess, 'a wild stab');
    assert.equal(alice2.snapshot.result.yours.guesses[0].correct, false);
  });

  // === Q4: the timer closes the question on its own ========================
  console.log('\nQ4 — automatic lock when time runs out');
  await emit(host2, EVENTS.HOST_NEXT_QUESTION, {});
  await emit(host2, EVENTS.HOST_CREATE_QUESTION, {
    draft: {
      type: QUESTION_TYPES.SINGLE_ANSWER,
      prompt: 'Fastest land animal?',
      correctAnswer: 'cheetah',
      timeLimitSeconds: 5, // the minimum allowed
    },
  });
  await waitFor(alice2, phaseIs(PHASES.QUESTION_ACTIVE), 'question 4');
  await emit(alice2, EVENTS.PLAYER_SUBMIT_ANSWER, {
    questionId: alice2.snapshot.question.id,
    value: 'Cheetah',
  });
  // No host lock this time: the server's own timer must close it.
  await waitFor(alice2, phaseIs(PHASES.QUESTION_RESULTS), 'automatic lock', 12000);
  check('question auto-locks and grades when the timer expires', () => {
    assert.equal(alice2.snapshot.result.correct, true);
    assert.equal(alice2.snapshot.result.totalScore, 400);
  });
  check('a player who never answered is told so', () => {
    assert.equal(bob.snapshot.result.answered, false);
    assert.equal(bob.snapshot.result.pointsAwarded, 0);
  });

  const tooLate = await emit(alice2, EVENTS.PLAYER_SUBMIT_ANSWER, {
    questionId: alice2.snapshot.question.id,
    value: 'changed my mind',
  });
  check('answers are refused once the question has closed', () =>
    assert.equal(tooLate.ok, false));

  // === Q5: steal ==========================================================
  console.log('\nQ5 — steal');
  await emit(host2, EVENTS.HOST_NEXT_QUESTION, {});
  await emit(host2, EVENTS.HOST_CREATE_QUESTION, {
    draft: {
      type: QUESTION_TYPES.SINGLE_ANSWER,
      prompt: 'Largest planet?',
      correctAnswer: 'Jupiter',
      timeLimitSeconds: 30,
      stealEnabled: true,
    },
  });
  await waitFor(bob, phaseIs(PHASES.QUESTION_ACTIVE), 'question 5');
  // Bob locks in first; Alice is also right, but later.
  await emit(bob, EVENTS.PLAYER_SUBMIT_ANSWER, { questionId: bob.snapshot.question.id, value: 'jupiter' });
  await emit(alice2, EVENTS.PLAYER_SUBMIT_ANSWER, { questionId: bob.snapshot.question.id, value: 'Jupiter' });
  await emit(host2, EVENTS.HOST_LOCK_QUESTION, {});
  await Promise.all([
    waitFor(bob, phaseIs(PHASES.STEAL), 'steal phase'),
    waitFor(alice2, phaseIs(PHASES.STEAL), 'steal phase'),
  ]);
  check('first correct player gets the steal choice, with targets', () => {
    assert.equal(bob.snapshot.stealChoice.amount, 50);
    assert.deepEqual(bob.snapshot.stealChoice.targets.map((t) => t.name), ['Alice']);
  });
  check('everyone else only sees who is choosing', () => {
    assert.equal(alice2.snapshot.stealChoice, null);
    assert.equal(alice2.snapshot.steal.winnerName, 'Bob');
    assert.equal(alice2.snapshot.steal.status, 'choosing');
  });

  const qid5 = bob.snapshot.stealChoice.questionId;
  const aliceSteal = await emit(alice2, EVENTS.PLAYER_STEAL_CHOICE, { questionId: qid5, targetId: bob.clientId });
  check('a non-winner cannot steal', () => assert.equal(aliceSteal.error.code, 'not_winner'));
  const selfSteal = await emit(bob, EVENTS.PLAYER_STEAL_CHOICE, { questionId: qid5, targetId: bob.clientId });
  check('the winner cannot target themselves', () => assert.equal(selfSteal.error.code, 'bad_target'));

  const bobSteal = await emit(bob, EVENTS.PLAYER_STEAL_CHOICE, { questionId: qid5, targetId: alice2.clientId });
  check('the winner can steal', () => assert.equal(bobSteal.ok, true));
  const again = await emit(bob, EVENTS.PLAYER_STEAL_CHOICE, { questionId: qid5, targetId: null });
  check('a second steal choice is refused', () => assert.equal(again.ok, false));

  await Promise.all([
    waitFor(bob, phaseIs(PHASES.QUESTION_RESULTS), 'q5 results'),
    waitFor(alice2, phaseIs(PHASES.QUESTION_RESULTS), 'q5 results'),
  ]);
  check('steal moves half the points and everyone sees the outcome', () => {
    assert.equal(bob.snapshot.result.totalScore, 150);
    assert.equal(alice2.snapshot.result.totalScore, 450);
    assert.equal(alice2.snapshot.steal.outcome, 'stole');
    assert.equal(alice2.snapshot.steal.targetName, 'Alice');
    assert.equal(alice2.snapshot.steal.amount, 50);
  });

  // === final leaderboard ==================================================
  console.log('\nfinal leaderboard');
  await emit(host2, EVENTS.HOST_END_QUIZ, {});
  await Promise.all([
    waitFor(alice2, phaseIs(PHASES.FINISHED), 'final results'),
    waitFor(bob, phaseIs(PHASES.FINISHED), 'final results'),
    waitFor(host2, phaseIs(PHASES.FINISHED), 'final results'),
  ]);
  check('everyone gets the same ranked leaderboard', () => {
    for (const client of [alice2, bob, host2]) {
      const ranking = client.snapshot.ranking;
      assert.equal(ranking.length, 2, `${client.label} ranking length`);
      assert.equal(ranking[0].name, 'Alice');
      assert.equal(ranking[0].score, 450);
      assert.equal(ranking[0].rank, 1);
      assert.equal(ranking[1].name, 'Bob');
      assert.equal(ranking[1].score, 150);
      assert.equal(ranking[1].rank, 2);
    }
  });

  for (const client of [alice2, bob, host2]) client.socket.disconnect();

  // === closing a room from the lobby =======================================
  console.log('\nclosing a room from the lobby');
  const host3 = makeClient('host3');
  const carol = makeClient('carol');
  await Promise.all([connected(host3), connected(carol)]);
  for (const client of [host3, carol]) {
    await emit(client, EVENTS.SESSION_HELLO, { clientId: client.clientId });
  }
  const room3 = await emit(host3, EVENTS.HOST_CREATE_ROOM, { clientId: host3.clientId });
  await emit(carol, EVENTS.PLAYER_JOIN_ROOM, { roomCode: room3.roomCode });
  await emit(carol, EVENTS.PLAYER_SET_NAME, { clientId: carol.clientId, name: 'Carol' });
  await waitFor(host3, (s) => s.players.length === 1, 'Carol in the lobby');

  const carolKicked = new Promise((resolve) =>
    carol.socket.once(EVENTS.SESSION_INVALID, resolve)
  );
  const hostKicked = new Promise((resolve) =>
    host3.socket.once(EVENTS.SESSION_INVALID, resolve)
  );
  const playerClose = await emit(carol, EVENTS.HOST_CLOSE_ROOM, {});
  check('a player cannot close the room', () => assert.equal(playerClose.ok, false));

  const closeResult = await emit(host3, EVENTS.HOST_CLOSE_ROOM, {});
  check('host can close the room before any question', () => assert.equal(closeResult.ok, true));
  const [carolReason, hostReason] = await Promise.all([carolKicked, hostKicked]);
  check('everyone in the room is told it closed', () => {
    assert.equal(carolReason.reason, 'room_closed');
    assert.equal(hostReason.reason, 'room_closed');
  });
  const rejoin = await emit(carol, EVENTS.PLAYER_JOIN_ROOM, { roomCode: room3.roomCode });
  check('a closed room cannot be joined again', () => assert.equal(rejoin.ok, false));

  for (const client of [host3, carol]) client.socket.disconnect();
  console.log(`\n${passed} checks passed\n`);
}

main().catch((err) => {
  console.error(`\nFAILED: ${err.message}\n`);
  process.exit(1);
});
