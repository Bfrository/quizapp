/**
 * public/js/host.js
 * -----------------------------------------------------------------------------
 * The host's side of the UI: room code + QR, the live question builder, live
 * submission tracking, manual grading of drawing guesses, and the scoreboard.
 *
 * `render(snapshot)` is the only entry point and is called for every ROOM_SYNC.
 * It is a pure function of the snapshot: pick a screen from `snapshot.phase`,
 * fill it in. Nothing is remembered between calls except two deliberate
 * caches (`renderedQr`, `reviewSignature`) that exist to avoid destroying DOM
 * the host might be interacting with.
 *
 * >>> ADDING A NEW QUESTION TYPE <<<
 * Two places here: `buildTypeFields` visibility is automatic (add a
 * `<div class="type-fields" data-for-type="your_type">` in index.html), and
 * `collectDraft` needs a branch that reads your fields into the draft.
 */
(function (Quiz) {
  const EVENTS = Quiz.EVENTS;
  const PHASES = Quiz.PHASES;
  const TYPES = Quiz.QUESTION_TYPES;
  const ui = Quiz.ui;
  const { $, el } = ui;

  let renderedQr = null; // avoid re-decoding the same QR image every snapshot
  let reviewSignature = null; // avoid rebuilding grading cards the host is using
  let gridSignature = null; // same idea for grid grading cards
  let gridMarks = new Map(); // playerId -> latest marks the host has seen/sent
  let gridPending = new Map(); // playerId -> grade messages awaiting the server ack
  let lastGridSnapshot = null;
  let lobbyPlayerCount = 0; // for the "close room?" confirmation

  // Points editor (lobby). Rebuilt only when its structure changes, so a
  // half-typed custom amount survives other players' snapshots.
  const ADJUST_STEP = 50;
  let adjustOpen = false;
  let customOpenFor = null; // player id whose custom-amount row is open
  let adjustSignature = null;
  let lobbyPlayers = [];

  // ==========================================================================
  // one-time wiring
  // ==========================================================================
  function init() {
    populateTypeSelect();
    addOptionRow();
    addOptionRow();
    addOptionRow();
    addOptionRow();

    $('q-type').addEventListener('change', onTypeChange);
    onTypeChange();

    $('btn-add-option').addEventListener('click', () => addOptionRow());
    $('q-number-answer').addEventListener('input', updateNumberPreview);

    $('form-question').addEventListener('submit', (event) => {
      event.preventDefault();
      askQuestion();
    });

    $('btn-lock').addEventListener('click', () => {
      // The button covers both closing answers and closing guessing; which one
      // depends on the phase it was rendered for.
      const action = $('btn-lock').dataset.action;
      Quiz.net.emit(action === 'guessing' ? EVENTS.HOST_LOCK_GUESSING : EVENTS.HOST_LOCK_QUESTION);
    });

    $('btn-reveal').addEventListener('click', () => Quiz.net.emit(EVENTS.HOST_REVEAL_RESULTS));
    $('btn-next').addEventListener('click', () => Quiz.net.emit(EVENTS.HOST_NEXT_QUESTION));
    $('btn-end-quiz').addEventListener('click', () => Quiz.net.emit(EVENTS.HOST_END_QUIZ));
    $('btn-end-quiz-lobby').addEventListener('click', () => Quiz.net.emit(EVENTS.HOST_END_QUIZ));
    $('btn-close-room').addEventListener('click', closeRoom);
    $('btn-adjust-points').addEventListener('click', () => {
      adjustOpen = !adjustOpen;
      customOpenFor = null;
      renderPlayersCard(lobbyPlayers);
    });
  }

  /**
   * Close the room from the lobby. Asks first when players would be kicked
   * out; an empty room just closes. The server answers with SESSION_INVALID
   * (room_closed), which app.js turns into "back to the start screen".
   */
  function closeRoom() {
    if (lobbyPlayerCount > 0) {
      const who = lobbyPlayerCount === 1 ? '1 player' : `${lobbyPlayerCount} players`;
      if (!window.confirm(`Close this room? ${who} will be sent back to the start screen.`)) return;
    }
    Quiz.net.emit(EVENTS.HOST_CLOSE_ROOM);
  }

  function populateTypeSelect() {
    const select = $('q-type');
    ui.replaceChildren(
      select,
      Quiz.listQuestionTypes().map((type) =>
        el('option', { text: type.label, attrs: { value: type.id } })
      )
    );
  }

  /** Show only the fields belonging to the selected type. */
  function onTypeChange() {
    const type = $('q-type').value;
    const def = Quiz.QUESTION_TYPE_DEFS[type] || {};
    ui.setText('q-type-help', def.description || '');

    document.querySelectorAll('.type-fields').forEach((node) => {
      node.hidden = node.dataset.forType !== type;
    });

    // Steal needs a "first correct answer", which only auto-graded types have.
    $('field-steal').hidden = !def.supportsSteal;

    // Drawing questions get their word from the word list, so the free-text
    // prompt becomes an optional extra instruction.
    const isDrawing = type === TYPES.DRAWING;
    $('field-prompt').hidden = false;
    $('q-prompt').placeholder = isDrawing
      ? 'Optional instruction, e.g. "no words or numbers!"'
      : 'Which planet is closest to the sun?';
    ui.setText('q-time-label', isDrawing ? 'Drawing time (seconds)' : 'Answer time (seconds)');
  }

  function addOptionRow(text, correct) {
    const row = el('div', { className: 'option-row' }, [
      el('input', {
        className: 'input option-text',
        attrs: {
          type: 'text',
          maxlength: String(Quiz.TEXT.LIMITS.OPTION_TEXT_MAX),
          placeholder: 'Answer option',
          value: text || '',
        },
      }),
      el('label', { className: 'option-correct' }, [
        el('input', {
          className: 'option-correct-box',
          attrs: Object.assign({ type: 'checkbox' }, correct ? { checked: 'checked' } : {}),
        }),
        el('span', { text: 'correct' }),
      ]),
    ]);
    $('q-options').appendChild(row);
  }

  /** Read the form into a draft object shaped for shared/questionTypes.js. */
  function collectDraft() {
    const type = $('q-type').value;
    const draft = {
      type,
      prompt: $('q-prompt').value,
      timeLimitSeconds: Number($('q-time').value),
      // The server ignores this for types that don't support stealing.
      stealEnabled: $('q-steal').checked,
    };

    if (type === TYPES.SINGLE_ANSWER) {
      draft.correctAnswer = $('q-correct-answer').value;
    } else if (type === TYPES.MULTI_SELECT) {
      draft.options = Array.from($('q-options').querySelectorAll('.option-row')).map((row) => ({
        text: row.querySelector('.option-text').value,
        correct: row.querySelector('.option-correct-box').checked,
      }));
    } else if (type === TYPES.NUMBER) {
      draft.correctAnswer = $('q-number-answer').value;
    } else if (type === TYPES.GRID) {
      const values = (id) => Array.from($(id).querySelectorAll('input')).map((i) => i.value);
      draft.columnLabels = values('q-grid-columns');
      draft.rowLabels = values('q-grid-rows');
      draft.pointsPerCell = $('q-grid-points').value;
    } else if (type === TYPES.DRAWING) {
      draft.guessTimeLimitSeconds = Number($('q-guess-time').value);
    }

    return draft;
  }

  const NUMBER_HELP =
    'One number (42) or a range (70-90). In a range every number from the lowest ' +
    'to the highest is correct, both ends included. Decimals: 2.5 or 2,5.';

  /**
   * Echo back how the number field will be read ("Correct: any number from
   * 70 to 90"), so the host can see a typo before asking the question. Uses
   * the same parser the server grades with.
   */
  function updateNumberPreview() {
    const text = $('q-number-answer').value;
    const preview = $('q-number-preview');
    if (!text.trim()) {
      preview.textContent = NUMBER_HELP;
      preview.classList.remove('is-bad');
      return;
    }
    const range = Quiz.TEXT.parseNumberOrRange(text);
    if (!range) {
      preview.textContent = "Can't read that — write one number (42) or a range (70-90).";
      preview.classList.add('is-bad');
      return;
    }
    preview.classList.remove('is-bad');
    preview.textContent =
      range.min === range.max
        ? `Correct: exactly ${range.min}.`
        : `Correct: any number from ${range.min} to ${range.max} (both included).`;
  }

  function askQuestion() {
    const draft = collectDraft();

    // Validated with the exact same function the server will run. This is only
    // to give instant feedback -- the server re-validates regardless.
    const validation = Quiz.validateQuestionDraft(draft);
    if (!validation.ok) {
      ui.setText('q-errors', validation.errors.join(' '));
      ui.setHidden('q-errors', false);
      return;
    }
    ui.setHidden('q-errors', true);

    Quiz.net.emit(EVENTS.HOST_CREATE_QUESTION, { draft }, (response) => {
      if (response && response.ok) {
        resetBuilder();
      } else if (response && response.errors) {
        ui.setText('q-errors', response.errors.join(' '));
        ui.setHidden('q-errors', false);
      }
    });
  }

  /** Clear the answer fields but keep the type and timer, which usually repeat. */
  function resetBuilder() {
    $('q-prompt').value = '';
    $('q-correct-answer').value = '';
    $('q-number-answer').value = '';
    // Grid headings belong to one question; points per cell usually repeats.
    document.querySelectorAll('#q-grid-columns input, #q-grid-rows input').forEach((input) => {
      input.value = '';
    });
    updateNumberPreview();
    $('q-options').textContent = '';
    addOptionRow();
    addOptionRow();
    addOptionRow();
    addOptionRow();
  }

  // ==========================================================================
  // rendering
  // ==========================================================================
  /** @param {object} snapshot the host view from server/sockets/sync.js */
  function render(snapshot) {
    switch (snapshot.phase) {
      case PHASES.LOBBY:
        renderLobby(snapshot);
        ui.showScreen('screen-host-lobby');
        break;
      case PHASES.QUESTION_ACTIVE:
      case PHASES.DRAWING_GUESSING:
        renderLive(snapshot);
        ui.showScreen('screen-host-live');
        break;
      case PHASES.HOST_REVIEW:
        renderReview(snapshot);
        ui.showScreen('screen-host-review');
        break;
      case PHASES.STEAL:
        renderSteal(snapshot);
        ui.showScreen('screen-host-steal');
        break;
      case PHASES.QUESTION_RESULTS:
        renderResults(snapshot);
        ui.showScreen('screen-host-results');
        break;
      case PHASES.FINISHED:
        ui.renderLeaderboard($('final-leaderboard'), snapshot.ranking || [], null);
        ui.showScreen('screen-final');
        break;
      default:
        break;
    }
  }

  function renderLobby(snapshot) {
    ui.setText('host-room-code', snapshot.roomCodeDisplay);
    ui.setText('host-join-url', snapshot.joinUrl || '');

    if (snapshot.qrDataUrl && snapshot.qrDataUrl !== renderedQr) {
      $('host-qr').src = snapshot.qrDataUrl;
      $('host-qr').hidden = false;
      renderedQr = snapshot.qrDataUrl;
    }

    lobbyPlayers = snapshot.players;
    renderPlayersCard(snapshot.players);
    ui.setText('host-player-count', String(snapshot.players.length));

    const asked = snapshot.totalQuestions;
    ui.setText(
      'builder-title',
      asked === 0 ? 'Create the first question' : `Create question ${asked + 1}`
    );
    ui.setHidden('btn-end-quiz-lobby', asked === 0);
    // Before any question: nothing to score, so offer closing instead.
    ui.setHidden('btn-close-room', asked !== 0);
    lobbyPlayerCount = snapshot.players.length;
  }

  /** Players card: the plain list, or the points editor when "± Points" is open. */
  function renderPlayersCard(players) {
    const hasPlayers = players.length > 0;
    if (!hasPlayers) adjustOpen = false;
    const button = $('btn-adjust-points');
    button.hidden = !hasPlayers;
    button.textContent = adjustOpen ? 'Done' : '± Points';
    button.setAttribute('aria-expanded', adjustOpen ? 'true' : 'false');

    ui.setHidden('host-player-list', adjustOpen);
    ui.setHidden('host-adjust-list', !adjustOpen);
    if (adjustOpen) renderAdjustList(players);
    else renderPlayerList(players);
  }

  /**
   * One row per player: name, score, −50 / +50 and "Custom" (opens a row for
   * any amount, added or subtracted). The list is rebuilt only when the set of
   * players or the open custom row changes; scores update in place.
   */
  function renderAdjustList(players) {
    const list = $('host-adjust-list');
    const signature = JSON.stringify([players.map((p) => [p.id, p.name]), customOpenFor]);
    if (signature !== adjustSignature) {
      adjustSignature = signature;
      const rows = [];
      players.forEach((player) => {
        rows.push(adjustRow(player));
        if (customOpenFor === player.id) rows.push(customRow(player));
      });
      ui.replaceChildren(list, rows);
    }
    // Live bits, without touching anything the host might be typing in.
    players.forEach((player) => {
      const row = list.querySelector(`.adjust-row[data-id="${CSS.escape(player.id)}"]`);
      if (!row) return;
      row.querySelector('.dot').classList.toggle('is-off', !player.connected);
      row.querySelector('.adjust-score').textContent = `${player.score} pts`;
    });
  }

  function adjustRow(player) {
    const minus = el('button', {
      className: 'btn btn-ghost btn-sm adjust-btn',
      text: `−${ADJUST_STEP}`,
      attrs: { type: 'button', 'aria-label': `Take ${ADJUST_STEP} points from ${player.name}` },
    });
    const plus = el('button', {
      className: 'btn btn-ghost btn-sm adjust-btn',
      text: `+${ADJUST_STEP}`,
      attrs: { type: 'button', 'aria-label': `Give ${player.name} ${ADJUST_STEP} points` },
    });
    const custom = el('button', {
      className: 'btn btn-ghost btn-sm adjust-btn' + (customOpenFor === player.id ? ' is-selected' : ''),
      text: 'Custom',
      attrs: {
        type: 'button',
        'aria-label': `Custom amount for ${player.name}`,
        'aria-expanded': customOpenFor === player.id ? 'true' : 'false',
      },
    });
    minus.addEventListener('click', () => sendAdjustment(player.id, -ADJUST_STEP));
    plus.addEventListener('click', () => sendAdjustment(player.id, ADJUST_STEP));
    custom.addEventListener('click', () => {
      customOpenFor = customOpenFor === player.id ? null : player.id;
      renderAdjustList(lobbyPlayers);
      const input = $('host-adjust-list').querySelector('.adjust-custom input');
      if (input) input.focus();
    });

    return el('li', { className: 'adjust-row', attrs: { 'data-id': player.id } }, [
      el('span', { className: 'dot' + (player.connected ? '' : ' is-off') }),
      el('span', { className: 'name', text: player.name }),
      el('span', { className: 'meta adjust-score', text: `${player.score} pts` }),
      el('span', { className: 'adjust-buttons' }, [minus, plus, custom]),
    ]);
  }

  function customRow(player) {
    const max = Quiz.TEXT.LIMITS.SCORE_ADJUST_MAX;
    const input = el('input', {
      className: 'input input-num',
      attrs: {
        type: 'number',
        inputmode: 'numeric',
        min: '1',
        max: String(max),
        step: '1',
        placeholder: 'Points',
        'aria-label': `Points to add or take for ${player.name}`,
      },
    });
    const error = el('span', { className: 'sub small is-bad adjust-error' });
    function amount() {
      const n = Number(input.value);
      if (!Number.isInteger(n) || n <= 0 || n > max) {
        error.textContent = `Enter a whole number from 1 to ${max}.`;
        input.focus();
        return null;
      }
      error.textContent = '';
      return n;
    }
    const add = el('button', {
      className: 'btn btn-good btn-sm',
      text: 'Add',
      attrs: { type: 'button' },
    });
    const subtract = el('button', {
      className: 'btn btn-bad btn-sm',
      text: 'Subtract',
      attrs: { type: 'button' },
    });
    function submit(sign) {
      const n = amount();
      if (n === null) return;
      sendAdjustment(player.id, sign * n, () => {
        customOpenFor = null;
        renderAdjustList(lobbyPlayers);
      });
    }
    add.addEventListener('click', () => submit(1));
    subtract.addEventListener('click', () => submit(-1));
    // Enter in the field means "Add".
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        submit(1);
      }
    });

    return el('li', { className: 'adjust-custom' }, [
      el('span', { className: 'sub small', text: `${player.name}:` }),
      input,
      add,
      subtract,
      error,
    ]);
  }

  /** Send one change; flash the player's score so repeated taps are visible. */
  function sendAdjustment(playerId, amount, onDone) {
    Quiz.net.emit(EVENTS.HOST_ADJUST_SCORE, { playerId, amount }, (response) => {
      if (!response || !response.ok) return; // the error toast is already shown
      const row = $('host-adjust-list').querySelector(`.adjust-row[data-id="${CSS.escape(playerId)}"]`);
      if (row) {
        const score = row.querySelector('.adjust-score');
        score.classList.remove('is-up', 'is-down');
        void score.offsetWidth; // restart the animation on repeated taps
        score.classList.add(amount > 0 ? 'is-up' : 'is-down');
      }
      if (onDone) onDone();
    });
  }

  function renderPlayerList(players) {
    const list = $('host-player-list');
    if (players.length === 0) {
      ui.replaceChildren(list, [
        el('li', { className: 'empty', text: 'Nobody yet — share the code above.' }),
      ]);
      return;
    }
    ui.replaceChildren(
      list,
      players.map((player) =>
        el('li', {}, [
          el('span', { className: 'dot' + (player.connected ? '' : ' is-off') }),
          el('span', { className: 'name', text: player.name }),
          el('span', {
            className: 'meta',
            text: player.connected ? `${player.score} pts` : 'reconnecting…',
          }),
        ])
      )
    );
  }

  function renderLive(snapshot) {
    const question = snapshot.question;
    const live = snapshot.live || {};
    if (!question) return;

    const isGuessing = snapshot.phase === PHASES.DRAWING_GUESSING;
    const isDrawing = question.type === TYPES.DRAWING;

    ui.setText('live-qnum', `Question ${snapshot.questionNumber}`);
    ui.setDeadline('live-countdown', isGuessing ? question.guessEndsAt : question.endsAt);

    ui.setText(
      'live-prompt',
      question.prompt || (isDrawing ? 'Everyone is drawing their secret word' : '')
    );

    if (isGuessing) {
      ui.setText('live-subtitle', 'Players are guessing each other’s drawings.');
    } else if (isDrawing) {
      ui.setText('live-subtitle', 'Players are drawing. Each got a different word.');
    } else {
      const def = Quiz.QUESTION_TYPE_DEFS[question.type] || {};
      ui.setText('live-subtitle', def.label || '');
    }

    // Only the host sees the answer key while the question is open.
    ui.setText(
      'live-answer-key',
      question.correctAnswerText ? `Correct answer: ${question.correctAnswerText}` : ''
    );

    ui.setText('live-status-title', isGuessing ? 'Guesses' : isDrawing ? 'Drawings' : 'Answers');
    const done = isGuessing ? live.guessedCount || 0 : live.submittedCount || 0;
    const total = isGuessing ? live.expectedGuessCount || 0 : live.playerCount || 0;
    ui.setText('live-status-count', `${done} / ${total}`);

    renderSubmissionStatus(live.submissionStatus || [], { isDrawing, isGuessing });

    const button = $('btn-lock');
    button.dataset.action = isGuessing ? 'guessing' : 'question';
    button.textContent = isGuessing ? 'Close guessing now' : 'Close answers now';
  }

  function renderSubmissionStatus(rows, { isDrawing, isGuessing }) {
    const list = $('live-status-list');
    if (rows.length === 0) {
      ui.replaceChildren(list, [el('li', { className: 'empty', text: 'No players in the room.' })]);
      return;
    }
    ui.replaceChildren(
      list,
      rows.map((row) => {
        const submitted = isGuessing ? row.hasGuess : isDrawing ? row.hasDrawing : row.hasAnswer;
        return el('li', {}, [
          el('span', { className: 'dot' + (row.connected ? '' : ' is-off') }),
          el('span', { className: 'name', text: row.name }),
          // The host is shown each player's secret word so they can follow along
          // and later grade the guesses.
          isDrawing && row.word ? el('span', { className: 'meta', text: row.word }) : null,
          el('span', {
            className: 'tick ' + (submitted ? 'is-good' : 'is-pending'),
            text: submitted ? '✓' : '…',
          }),
        ]);
      })
    );
  }

  /**
   * The manual grading screen for drawing questions. Rebuilt only when
   * something actually changed, so a half-typed point value isn't wiped by an
   * unrelated snapshot (e.g. another player reconnecting).
   */
  function renderReview(snapshot) {
    if (snapshot.question && snapshot.question.answerKind === 'grid') {
      renderGridReview(snapshot);
      return;
    }
    gridSignature = null;
    $('review-list').classList.remove('is-grid');
    ui.setText('review-title', 'Grade the guesses');
    ui.setText(
      'review-help',
      'Each card shows a drawing, the word it was meant to be, and what the guesser said. ' +
        'Mark each one right or wrong — this is the only scoring for drawing questions.'
    );

    const items = (snapshot.live && snapshot.live.reviewItems) || [];
    const ungraded = (snapshot.live && snapshot.live.ungradedCount) || 0;
    ui.setText(
      'review-remaining',
      ungraded > 0 ? `${ungraded} left to grade` : 'all graded'
    );

    const signature = JSON.stringify(
      items.map((item) => [item.guesserId, item.correct, item.pointsAwarded, item.hasGuess])
    );
    if (signature === reviewSignature) return;
    reviewSignature = signature;

    const container = $('review-list');
    if (items.length === 0) {
      ui.replaceChildren(container, [
        el('div', { className: 'card' }, [
          el('p', {
            className: 'sub',
            text: 'Nobody had a drawing to guess this round. Show the results to move on.',
          }),
        ]),
      ]);
      return;
    }

    ui.replaceChildren(container, items.map(reviewCard));
  }

  // --------------------------------------------------------------------------
  // 4x4 grid grading
  // --------------------------------------------------------------------------

  /**
   * One card per player: their 16 answers as buttons the host taps to mark
   * correct, a running "N correct × P = total" line, "All"/"None" shortcuts
   * and an optional total override. Cards are built once per question; later
   * snapshots only update marks/totals in place, so taps feel instant and a
   * half-typed override survives other activity.
   */
  function renderGridReview(snapshot) {
    lastGridSnapshot = snapshot;
    reviewSignature = null; // the drawing cache doesn't apply here
    const question = snapshot.question;
    const reviews = (snapshot.live && snapshot.live.gridReviews) || [];
    const per = question.grid ? question.grid.pointsPerCell : 0;

    ui.setText('review-title', 'Grade the grids');
    ui.setText(
      'review-help',
      `Tap every correct answer (it turns green). Each correct cell is worth ${per} points — ` +
        'or type a total to override. Unticked cells count as wrong.'
    );
    ui.setText('review-remaining', reviews.length === 1 ? '1 grid' : `${reviews.length} grids`);

    const container = $('review-list');
    container.classList.add('is-grid');
    const signature = JSON.stringify([question.id, reviews.map((r) => [r.playerId, r.cells])]);
    if (signature !== gridSignature) {
      gridSignature = signature;
      gridMarks = new Map();
      if (reviews.length === 0) {
        ui.replaceChildren(container, [
          el('div', { className: 'card' }, [
            el('p', { className: 'sub', text: 'Nobody filled in the grid. Show the results to move on.' }),
          ]),
        ]);
        return;
      }
      ui.replaceChildren(container, reviews.map((review) => gridCard(question, review)));
    }
    reviews.forEach((review) => updateGridCard(question, review));
  }

  function gridCardFor(playerId) {
    return $('review-list').querySelector(`.grid-card[data-player="${CSS.escape(playerId)}"]`);
  }

  function gridCard(question, review) {
    const card = el('div', { className: 'review-card grid-card', attrs: { 'data-player': review.playerId } });
    const summary = el('span', { className: 'grid-summary' });
    card.appendChild(
      el('div', { className: 'row row-between grid-card-head' }, [
        el('strong', { text: review.playerName }),
        summary,
      ])
    );

    card.appendChild(
      ui.buildGridBoard(question.grid, (index) => {
        const text = review.cells[index] || '';
        const button = el('button', {
          className: 'grid-cell grid-cell-grade',
          text: text || '—',
          attrs: { type: 'button', 'data-index': String(index), 'aria-pressed': 'false' },
        });
        if (!text) {
          button.disabled = true;
          button.classList.add('is-empty');
        } else {
          button.addEventListener('click', () => toggleGridCell(review.playerId, index));
        }
        return button;
      })
    );

    const allButton = el('button', { className: 'btn btn-ghost btn-sm', text: 'All correct', attrs: { type: 'button' } });
    const noneButton = el('button', { className: 'btn btn-ghost btn-sm', text: 'None', attrs: { type: 'button' } });
    allButton.addEventListener('click', () =>
      sendGridMarks(review.playerId, review.cells.map((cell) => Boolean(cell)))
    );
    noneButton.addEventListener('click', () =>
      sendGridMarks(review.playerId, review.cells.map(() => false))
    );

    const override = el('input', {
      className: 'input input-num grid-override',
      attrs: {
        type: 'number',
        min: '0',
        step: '1',
        placeholder: 'auto',
        'aria-label': `Override total points for ${review.playerName}`,
      },
    });
    override.addEventListener('change', () => {
      const raw = override.value.trim();
      const points = raw === '' ? null : Number(raw);
      if (points !== null && (!Number.isInteger(points) || points < 0)) {
        ui.toast('Points must be a whole number, 0 or more.');
        return;
      }
      sendGridMarks(review.playerId, currentMarks(review.playerId), points);
    });

    card.appendChild(
      el('div', { className: 'row row-wrap grid-card-actions' }, [
        allButton,
        noneButton,
        el('span', { className: 'sub small grid-override-label', text: 'Total override:' }),
        override,
      ])
    );
    return card;
  }

  /** Paint marks + totals from the latest snapshot (or optimistic local state). */
  function updateGridCard(question, review) {
    const card = gridCardFor(review.playerId);
    if (!card) return;
    // While grades for this player are still in flight, this snapshot is
    // older than what the host sees; adopting it would undo the newer taps
    // (and the next tap would send the stale set). The last ack re-renders.
    if ((gridPending.get(review.playerId) || 0) > 0) return;
    gridMarks.set(review.playerId, review.marks.slice());
    paintGridMarks(card, review.marks);

    const per = question.grid ? question.grid.pointsPerCell : 0;
    card.querySelector('.grid-summary').textContent =
      review.pointsOverride != null
        ? `${review.correctCount} correct · override = ${review.pointsAwarded} pts`
        : `${review.correctCount} correct × ${per} = ${review.pointsAwarded} pts`;

    const override = card.querySelector('.grid-override');
    if (document.activeElement !== override) {
      override.value = review.pointsOverride == null ? '' : String(review.pointsOverride);
    }
  }

  function paintGridMarks(card, marks) {
    card.querySelectorAll('.grid-cell-grade').forEach((button) => {
      const on = Boolean(marks[Number(button.dataset.index)]);
      button.classList.toggle('is-correct', on);
      button.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }

  function currentMarks(playerId) {
    return (gridMarks.get(playerId) || new Array(16).fill(false)).slice();
  }

  function toggleGridCell(playerId, index) {
    const marks = currentMarks(playerId);
    marks[index] = !marks[index];
    sendGridMarks(playerId, marks);
  }

  /**
   * Always sends the complete set of marks (never a toggle), so the server
   * state matches exactly what the host sees. Painted immediately; the next
   * snapshot confirms it.
   */
  function sendGridMarks(playerId, marks, points) {
    gridMarks.set(playerId, marks.slice());
    const card = gridCardFor(playerId);
    if (card) paintGridMarks(card, marks);
    const payload = { playerId, marks };
    if (points !== undefined) payload.points = points;
    gridPending.set(playerId, (gridPending.get(playerId) || 0) + 1);
    let settled = false;
    function settle() {
      if (settled) return;
      settled = true;
      const left = Math.max(0, (gridPending.get(playerId) || 1) - 1);
      gridPending.set(playerId, left);
      // All caught up: the server's state now matches the host's taps, so
      // repaint from the newest snapshot (totals, override field).
      if (left === 0 && lastGridSnapshot && lastGridSnapshot.phase === PHASES.HOST_REVIEW) {
        renderGridReview(lastGridSnapshot);
      }
    }
    Quiz.net.emit(EVENTS.HOST_GRADE_GRID, payload, settle);
    // No ack (e.g. the connection dropped): stop holding back snapshots.
    setTimeout(settle, 5000);
  }

  function reviewCard(item) {
    const graded = item.correct !== null;
    const card = el('div', {
      className:
        'review-card' +
        (graded ? (item.correct ? ' is-graded-good' : ' is-graded-bad') : ''),
    });

    if (item.imageData) {
      card.appendChild(
        el('img', {
          className: 'drawing',
          attrs: { src: item.imageData, alt: `Drawing by ${item.drawerName}` },
        })
      );
    }

    card.appendChild(
      el('p', { className: 'review-meta', text: `${item.drawerName} drew: ${item.word}` })
    );
    card.appendChild(
      el('p', { className: 'review-meta', text: `${item.guesserName} guessed:` })
    );
    card.appendChild(
      el('p', {
        className: 'review-guess',
        text: item.hasGuess && item.guess ? `“${item.guess}”` : '(no guess submitted)',
      })
    );

    if (!item.hasGuess) {
      card.appendChild(
        el('p', { className: 'sub small', text: 'Nothing to grade — counts as incorrect.' })
      );
      return card;
    }

    // Optional custom point value; blank means "the standard amount".
    const pointsInput = el('input', {
      className: 'input input-num',
      attrs: { type: 'number', min: '0', placeholder: 'pts', 'aria-label': 'Points to award' },
    });

    const correctButton = el('button', {
      className: 'btn btn-good btn-sm' + (item.correct === true ? ' is-selected' : ''),
      text: 'Correct',
      attrs: { type: 'button' },
    });
    correctButton.addEventListener('click', () => {
      Quiz.net.emit(EVENTS.HOST_GRADE_GUESS, {
        guesserId: item.guesserId,
        correct: true,
        points: pointsInput.value === '' ? undefined : Number(pointsInput.value),
      });
    });

    const wrongButton = el('button', {
      className: 'btn btn-bad btn-sm' + (item.correct === false ? ' is-selected' : ''),
      text: 'Incorrect',
      attrs: { type: 'button' },
    });
    wrongButton.addEventListener('click', () => {
      Quiz.net.emit(EVENTS.HOST_GRADE_GUESS, { guesserId: item.guesserId, correct: false });
    });

    card.appendChild(el('div', { className: 'row row-wrap' }, [correctButton, wrongButton, pointsInput]));
    if (graded) {
      card.appendChild(
        el('p', { className: 'review-meta', text: `Awarded ${item.pointsAwarded} points` })
      );
    }
    return card;
  }

  function renderResults(snapshot) {
    const question = snapshot.question;
    ui.setText('results-qnum', String(snapshot.questionNumber));
    ui.setText(
      'results-prompt',
      question ? question.prompt || 'Drawing round' : ''
    );
    ui.setText(
      'results-answer-key',
      question && question.correctAnswerText
        ? `Correct answer: ${question.correctAnswerText}`
        : ''
    );
    const stealText = ui.describeSteal(snapshot.steal, null);
    ui.setText('results-steal', stealText);
    ui.setHidden('results-steal', !stealText);
    ui.renderLeaderboard($('results-scoreboard'), ui.sortByScore(snapshot.players), null);
  }

  /** The winner is picking a steal target; the host just watches the clock. */
  function renderSteal(snapshot) {
    const steal = snapshot.steal || {};
    ui.setDeadline('host-steal-countdown', steal.endsAt);
    ui.setText('host-steal-text', ui.describeSteal(snapshot.steal, null));
    ui.renderLeaderboard($('host-steal-scoreboard'), ui.sortByScore(snapshot.players), null);
  }

  /** Reset per-room caches so a new room re-renders from scratch. */
  function reset() {
    renderedQr = null;
    reviewSignature = null;
    adjustOpen = false;
    customOpenFor = null;
    adjustSignature = null;
    lobbyPlayers = [];
    gridSignature = null;
    gridMarks = new Map();
    gridPending = new Map();
    lastGridSnapshot = null;
  }

  Quiz.host = { init, render, reset };
})((window.Quiz = window.Quiz || {}));
