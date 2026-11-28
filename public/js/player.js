/**
 * public/js/player.js
 * -----------------------------------------------------------------------------
 * The player's side of the UI: waiting room, answering, drawing, guessing,
 * per-question feedback and the final leaderboard.
 *
 * `render(snapshot)` runs on every ROOM_SYNC. Snapshots arrive whenever ANY
 * player does anything, so the one rule to respect here is:
 *
 *     never rebuild an input the player might be using.
 *
 * That is what `answerKey` / `guessKey` are for: the answer area is rebuilt
 * only when the question actually changes, so a half-typed answer or a
 * half-finished drawing survives other people's activity.
 *
 * >>> ADDING A NEW QUESTION TYPE <<<
 * Add a branch to `buildAnswerArea` keyed on `question.answerKind` (set in
 * shared/questionTypes.js) and emit PLAYER_SUBMIT_ANSWER with whatever value
 * your grader expects.
 */
(function (Quiz) {
  const EVENTS = Quiz.EVENTS;
  const PHASES = Quiz.PHASES;
  const ui = Quiz.ui;
  const { $, el } = ui;

  let answerKey = null; // question id the answer area was built for
  let guessKey = null; // question id the guess screen was built for
  let canvas = null; // active drawing controller, if any
  let autoSubmitTimer = null;
  let stealKey = null; // question id + target ids the steal buttons were built for
  let stealSentFor = null; // question id a steal choice was already sent for

  // ==========================================================================
  // one-time wiring
  // ==========================================================================
  function init() {
    $('form-guess').addEventListener('submit', (event) => {
      event.preventDefault();
      submitGuess();
    });
    $('ps-skip').addEventListener('click', () => sendStealChoice(null));
  }

  // ==========================================================================
  // rendering
  // ==========================================================================
  /** @param {object} snapshot the player view from server/sockets/sync.js */
  function render(snapshot) {
    switch (snapshot.phase) {
      case PHASES.LOBBY:
        renderWaiting(
          snapshot,
          snapshot.totalQuestions === 0
            ? 'Waiting for the host to start…'
            : 'Waiting for the next question…'
        );
        break;
      case PHASES.QUESTION_ACTIVE:
        renderQuestion(snapshot);
        break;
      case PHASES.DRAWING_GUESSING:
        renderGuess(snapshot);
        break;
      case PHASES.HOST_REVIEW:
        renderWaiting(snapshot, 'The host is marking the guesses…');
        break;
      case PHASES.STEAL:
        // Only the winner gets `stealChoice`; everyone else waits on them.
        if (snapshot.stealChoice) renderStealChoice(snapshot);
        else renderWaiting(snapshot, ui.describeSteal(snapshot.steal, snapshot.you.id));
        break;
      case PHASES.QUESTION_RESULTS:
        renderResults(snapshot);
        break;
      case PHASES.FINISHED:
        ui.renderLeaderboard($('final-leaderboard'), snapshot.ranking || [], snapshot.you.id);
        ui.showScreen('screen-final');
        break;
      default:
        break;
    }
  }

  function renderWaiting(snapshot, message) {
    clearCanvas();
    ui.setText('player-name', snapshot.you.name);
    ui.setText('player-score', `${snapshot.you.score} points`);
    ui.setText('player-waiting-text', message);
    ui.setText('player-count', String(snapshot.players.length));

    ui.replaceChildren(
      $('player-list'),
      snapshot.players.map((player) =>
        el('li', { className: player.id === snapshot.you.id ? 'is-you' : '' }, [
          el('span', { className: 'dot' + (player.connected ? '' : ' is-off') }),
          el('span', { className: 'name', text: player.name }),
          el('span', { className: 'meta', text: `${player.score} pts` }),
        ])
      )
    );
    ui.showScreen('screen-player-lobby');
  }

  function renderQuestion(snapshot) {
    const question = snapshot.question;
    if (!question) return;

    ui.setText('pq-num', `Question ${snapshot.questionNumber}`);
    ui.setDeadline('pq-countdown', question.endsAt);
    ui.setText('pq-prompt', question.prompt || 'Draw your word!');

    if (answerKey !== question.id) {
      answerKey = question.id;
      buildAnswerArea(snapshot);
    }

    const submitted =
      question.answerKind === 'canvas'
        ? snapshot.yourDrawingSubmitted
        : snapshot.yourAnswer != null &&
          snapshot.yourAnswer !== '' &&
          !(Array.isArray(snapshot.yourAnswer) && snapshot.yourAnswer.length === 0);
    ui.setHidden('pq-submitted', !submitted);
    ui.setText(
      'pq-submitted',
      question.answerKind === 'canvas'
        ? 'Drawing sent — you can keep editing and send again.'
        : 'Answer submitted — you can still change it.'
    );

    ui.showScreen('screen-player-question');
  }

  /**
   * Build the input widgets for the current question type.
   * Called once per question, never on every snapshot.
   */
  function buildAnswerArea(snapshot) {
    const question = snapshot.question;
    const area = $('pq-answer-area');
    clearCanvas();
    area.textContent = '';

    if (question.answerKind === 'text') {
      buildTextAnswer(area, question, snapshot.yourAnswer);
    } else if (question.answerKind === 'options') {
      buildOptionsAnswer(area, question, snapshot.yourAnswer);
    } else if (question.answerKind === 'number') {
      buildNumberAnswer(area, question, snapshot.yourAnswer);
    } else if (question.answerKind === 'canvas') {
      buildCanvasAnswer(area, question);
    } else {
      area.appendChild(
        el('p', { className: 'sub', text: 'This question type is not supported by your client.' })
      );
    }
  }

  function buildTextAnswer(area, question, existing) {
    const input = el('input', {
      className: 'input',
      attrs: {
        type: 'text',
        maxlength: String(Quiz.TEXT.LIMITS.ANSWER_MAX),
        placeholder: 'Your answer',
        'aria-label': 'Your answer',
        autocomplete: 'off',
        value: existing || '',
      },
    });
    const form = el('form', { className: 'stack' }, [
      input,
      el('button', { className: 'btn btn-primary btn-lg', text: 'Submit answer', attrs: { type: 'submit' } }),
    ]);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (!input.value.trim()) return;
      Quiz.net.emit(EVENTS.PLAYER_SUBMIT_ANSWER, {
        questionId: question.id,
        value: input.value,
      });
    });
    area.appendChild(form);
  }

  /**
   * Number questions. `inputmode="decimal"` brings up the numeric keypad on
   * phones; that keypad has no minus key on iPhones, so a ± button flips the
   * sign. (Deliberately not <input type="number">: it rejects "2,5" in many
   * locales and accepts things like "1e5".) The text is checked with the same
   * parser the server grades with, so a typo is caught here, not marked wrong.
   */
  function buildNumberAnswer(area, question, existing) {
    const input = el('input', {
      className: 'input input-number-answer',
      attrs: {
        type: 'text',
        inputmode: 'decimal',
        maxlength: '40',
        placeholder: 'Your number',
        'aria-label': 'Your number',
        autocomplete: 'off',
        value: existing || '',
      },
    });
    const signButton = el('button', {
      className: 'btn btn-ghost',
      text: '±',
      attrs: { type: 'button', 'aria-label': 'Make negative / positive' },
    });
    signButton.addEventListener('click', () => {
      const value = input.value.trim();
      input.value = value.startsWith('-') ? value.slice(1) : '-' + value;
      input.focus();
    });
    const hint = el('p', { className: 'sub small is-bad', text: 'Enter a number, like 42 or 2,5.' });
    hint.hidden = true;

    const form = el('form', { className: 'stack' }, [
      el('div', { className: 'row' }, [input, signButton]),
      hint,
      el('button', { className: 'btn btn-primary btn-lg', text: 'Submit answer', attrs: { type: 'submit' } }),
    ]);
    input.addEventListener('input', () => {
      hint.hidden = true;
    });
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (!input.value.trim()) return;
      if (Quiz.TEXT.parseNumber(input.value) === null) {
        hint.hidden = false;
        return;
      }
      Quiz.net.emit(EVENTS.PLAYER_SUBMIT_ANSWER, {
        questionId: question.id,
        value: input.value.trim(),
      });
    });
    area.appendChild(form);
  }

  function buildOptionsAnswer(area, question, existing) {
    const selected = new Set(Array.isArray(existing) ? existing : existing ? [existing] : []);
    const container = el('div', { className: 'option-buttons' });

    function send() {
      Quiz.net.emit(EVENTS.PLAYER_SUBMIT_ANSWER, {
        questionId: question.id,
        value: Array.from(selected),
      });
    }

    question.options.forEach((option) => {
      const button = el('button', {
        className: 'btn btn-lg' + (selected.has(option.id) ? ' is-selected' : ''),
        text: option.text,
        attrs: { type: 'button' },
      });
      button.addEventListener('click', () => {
        if (question.allowMultiple) {
          if (selected.has(option.id)) selected.delete(option.id);
          else selected.add(option.id);
          button.classList.toggle('is-selected', selected.has(option.id));
          // With several correct options the player confirms with the button
          // below, so they can finish choosing before committing.
        } else {
          selected.clear();
          selected.add(option.id);
          container.querySelectorAll('.btn').forEach((other) => other.classList.remove('is-selected'));
          button.classList.add('is-selected');
          send();
        }
      });
      container.appendChild(button);
    });

    area.appendChild(container);

    if (question.allowMultiple) {
      area.appendChild(
        el('p', { className: 'sub small', text: 'Pick every answer you think is correct.' })
      );
      const submit = el('button', {
        className: 'btn btn-primary btn-lg',
        text: 'Submit answer',
        attrs: { type: 'button' },
      });
      submit.addEventListener('click', send);
      area.appendChild(submit);
    }
  }

  function buildCanvasAnswer(area, question) {
    area.appendChild(el('p', { className: 'sub small center', text: 'Your secret word' }));
    area.appendChild(el('p', { className: 'secret-word', text: question.yourWord || '(none)' }));

    const canvasHost = el('div');
    area.appendChild(canvasHost);
    // Lets the layout widen and tighten up around the board (styles.css).
    document.body.classList.add('is-drawing');
    canvas = Quiz.drawing.mount(canvasHost);

    function send() {
      if (!canvas) return;
      Quiz.net.emit(EVENTS.PLAYER_SUBMIT_DRAWING, {
        questionId: question.id,
        imageData: canvas.toDataURL(),
      });
    }

    const submit = el('button', {
      className: 'btn btn-primary btn-lg',
      text: 'Send drawing',
      attrs: { type: 'button' },
    });
    submit.addEventListener('click', send);
    area.appendChild(submit);
    area.appendChild(
      el('p', {
        className: 'sub small center',
        text: 'Sent automatically when time runs out, so keep drawing until then.',
      })
    );

    // Safety net: a player who never presses the button still gets their work
    // submitted, just before the server closes the question.
    clearTimeout(autoSubmitTimer);
    const msLeft = question.endsAt - Quiz.net.now();
    autoSubmitTimer = setTimeout(() => {
      if (canvas && canvas.hasContent()) send();
    }, Math.max(250, msLeft - 1200));
  }

  function clearCanvas() {
    if (canvas && typeof canvas.destroy === 'function') canvas.destroy();
    document.body.classList.remove('is-drawing');
    canvas = null;
    clearTimeout(autoSubmitTimer);
    autoSubmitTimer = null;
  }

  function renderGuess(snapshot) {
    clearCanvas();
    const task = snapshot.guessTask || {};
    ui.setDeadline('pg-countdown', task.guessEndsAt);

    const image = $('pg-image');
    if (task.imageData) {
      if (image.dataset.for !== String(task.questionId)) {
        image.src = task.imageData;
        image.dataset.for = String(task.questionId);
      }
      image.hidden = false;
      ui.setHidden('pg-empty', true);
      $('form-guess').hidden = false;
    } else {
      image.hidden = true;
      image.removeAttribute('src');
      delete image.dataset.for;
      ui.setHidden('pg-empty', false);
      $('form-guess').hidden = true;
    }

    // Prefill the player's existing guess once, then leave the field alone.
    if (guessKey !== task.questionId) {
      guessKey = task.questionId;
      $('input-guess').value = task.yourGuess || '';
    }
    ui.setHidden('pg-submitted', !task.yourGuess);

    ui.showScreen('screen-player-guess');
  }

  function submitGuess() {
    const value = $('input-guess').value;
    if (!value.trim() || !guessKey) return;
    Quiz.net.emit(EVENTS.PLAYER_SUBMIT_GUESS, { questionId: guessKey, guess: value });
  }

  /**
   * The winner's steal screen. Buttons are rebuilt only when the set of
   * targets changes (e.g. someone disconnects), and once a choice is sent
   * everything is disabled -- the choice is final.
   */
  function renderStealChoice(snapshot) {
    clearCanvas();
    const choice = snapshot.stealChoice;
    const sent = stealSentFor === choice.questionId;

    ui.setDeadline('ps-countdown', choice.endsAt);
    ui.setText(
      'ps-help',
      `Take up to ${choice.amount} points from another player — or let them keep it. ` +
        'Your choice is final.'
    );

    const key = choice.questionId + '|' + choice.targets.map((t) => t.id).join(',');
    if (stealKey !== key) {
      stealKey = key;
      ui.replaceChildren(
        $('ps-targets'),
        choice.targets.map((target) => {
          const button = el('button', {
            className: 'btn btn-lg',
            attrs: { type: 'button', 'data-target': target.id },
          }, [
            el('span', { className: 'name', text: `Steal from ${target.name}` }),
            el('span', { className: 'meta', text: ` (${target.score} pts)` }),
          ]);
          button.addEventListener('click', () => sendStealChoice(target.id));
          return button;
        })
      );
    }

    $('ps-targets').querySelectorAll('.btn').forEach((button) => {
      button.disabled = sent;
    });
    $('ps-skip').disabled = sent;
    ui.setHidden('ps-sent', !sent);
    ui.showScreen('screen-player-steal');
  }

  function sendStealChoice(targetId) {
    const questionId = stealKey ? stealKey.split('|')[0] : null;
    if (!questionId || stealSentFor === questionId) return;
    stealSentFor = questionId;
    $('ps-targets').querySelectorAll('.btn').forEach((button) => {
      button.disabled = true;
    });
    $('ps-skip').disabled = true;
    ui.setHidden('ps-sent', false);

    Quiz.net.emit(EVENTS.PLAYER_STEAL_CHOICE, { questionId, targetId }, (response) => {
      // Rejected (e.g. that target just left): let the winner pick again. The
      // server's error toast explains why.
      if (response && !response.ok && response.error && response.error.code === 'bad_target') {
        stealSentFor = null;
        stealKey = null;
      }
    });
  }

  function renderResults(snapshot) {
    clearCanvas();
    // Force a fresh answer area for the next question.
    answerKey = null;
    guessKey = null;
    stealKey = null;

    const stealText = ui.describeSteal(snapshot.steal, snapshot.you.id);
    ui.setText('pr-steal', stealText);
    ui.setHidden('pr-steal-card', !stealText);

    const result = snapshot.result;
    if (!result) {
      renderWaiting(snapshot, 'Waiting for the host…');
      return;
    }

    const verdict = $('pr-verdict');
    if (!result.answered) {
      verdict.textContent = 'No answer';
      verdict.className = 'verdict is-bad';
    } else if (result.correct) {
      verdict.textContent = 'Correct!';
      verdict.className = 'verdict is-good';
    } else {
      verdict.textContent = 'Not this time';
      verdict.className = 'verdict is-bad';
    }
    ui.setText(
      'pr-points',
      result.pointsAwarded > 0 ? `+${result.pointsAwarded} points` : 'No points this round'
    );

    ui.replaceChildren(
      $('pr-detail'),
      result.kind === 'drawing' ? drawingDetail(result) : autoDetail(result)
    );

    ui.setText('pr-score', String(result.totalScore));
    ui.renderLeaderboard($('pr-scoreboard'), snapshot.scoreboard || [], snapshot.you.id);
    ui.showScreen('screen-player-results');
  }

  function autoDetail(result) {
    return [
      el('p', { className: 'review-meta', text: 'Your answer' }),
      el('p', {
        className: 'review-guess',
        text: result.yourAnswerText ? result.yourAnswerText : '(nothing submitted)',
      }),
      el('p', { className: 'review-meta', text: 'Correct answer' }),
      el('p', { className: 'review-guess', text: result.correctAnswerText || '—' }),
    ];
  }

  /**
   * Drawing feedback shows both halves of the round: the drawing this player
   * guessed at (with the real word), and how their own drawing was read.
   */
  function drawingDetail(result) {
    const nodes = [];

    if (result.guessed) {
      nodes.push(el('p', { className: 'review-meta', text: `${result.guessed.drawerName} drew:` }));
      if (result.guessed.imageData) {
        nodes.push(
          el('img', {
            className: 'drawing',
            attrs: { src: result.guessed.imageData, alt: 'The drawing you guessed at' },
          })
        );
      }
      nodes.push(
        el('p', { className: 'review-meta', text: 'It was meant to be' }),
        el('p', { className: 'review-guess', text: result.guessed.word || '—' }),
        el('p', { className: 'review-meta', text: 'You guessed' }),
        el('p', {
          className: 'review-guess',
          text: result.guessed.yourGuess ? `“${result.guessed.yourGuess}”` : '(no guess)',
        })
      );
    } else {
      nodes.push(
        el('p', { className: 'sub', text: 'You had no drawing to guess this round.' })
      );
    }

    if (result.yours) {
      nodes.push(el('hr', { className: 'sep' }));
      nodes.push(
        el('p', { className: 'review-meta', text: `Your word was: ${result.yours.word || '—'}` })
      );
      if (result.yours.imageData) {
        nodes.push(
          el('img', {
            className: 'drawing',
            attrs: { src: result.yours.imageData, alt: 'Your drawing' },
          })
        );
      }
      if (result.yours.guesses && result.yours.guesses.length) {
        nodes.push(el('p', { className: 'review-meta', text: 'What others guessed:' }));
        nodes.push(
          el(
            'ul',
            { className: 'player-list' },
            result.yours.guesses.map((guess) =>
              el('li', {}, [
                el('span', { className: 'name', text: guess.guess || '(no guess)' }),
                el('span', {
                  className: 'tick ' + (guess.correct ? 'is-good' : 'is-bad'),
                  text: guess.correct ? '✓' : '✗',
                }),
              ])
            )
          )
        );
      }
    }

    return nodes;
  }

  /** Reset per-room caches so a new room re-renders from scratch. */
  function reset() {
    answerKey = null;
    guessKey = null;
    stealKey = null;
    stealSentFor = null;
    clearCanvas();
  }

  Quiz.player = { init, render, reset };
})((window.Quiz = window.Quiz || {}));
