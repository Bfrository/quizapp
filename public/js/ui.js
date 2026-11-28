/**
 * public/js/ui.js
 * -----------------------------------------------------------------------------
 * Small DOM helpers shared by host.js and player.js: screen switching, toasts,
 * element building and the countdown ticker.
 *
 * Everything that renders user-supplied text (names, answers, guesses) does so
 * via textContent, never innerHTML -- a display name is arbitrary text and must
 * never be able to inject markup.
 */
(function (Quiz) {
  /** @returns {HTMLElement} */
  function $(id) {
    return document.getElementById(id);
  }

  /**
   * Build an element.
   * @param {string} tag
   * @param {{className?: string, text?: string, attrs?: object}} [options]
   * @param {Array<Node|null>} [children]
   */
  function el(tag, options, children) {
    const node = document.createElement(tag);
    const opts = options || {};
    if (opts.className) node.className = opts.className;
    if (opts.text != null) node.textContent = opts.text;
    if (opts.attrs) {
      for (const [key, value] of Object.entries(opts.attrs)) {
        if (value != null && value !== false) node.setAttribute(key, value);
      }
    }
    (children || []).forEach((child) => {
      if (child) node.appendChild(child);
    });
    return node;
  }

  /** Replace an element's children. */
  function replaceChildren(parent, nodes) {
    parent.textContent = '';
    nodes.forEach((node) => node && parent.appendChild(node));
  }

  let visibleScreen = null;

  /**
   * Show exactly one screen (pass an unknown id to show none).
   *
   * Called on every snapshot, so it must be a no-op when nothing changed --
   * otherwise the scroll reset below would yank the host's grading page every
   * time a player submits something.
   */
  function showScreen(id) {
    if (id === visibleScreen) return;
    visibleScreen = id;
    document.querySelectorAll('.screen').forEach((section) => {
      section.hidden = section.id !== id;
    });
    if (window.scrollY > 0) window.scrollTo({ top: 0 });
  }

  /** @returns {string|null} the id of the visible screen. */
  function currentScreen() {
    return visibleScreen;
  }

  let toastTimer = null;
  /**
   * Transient message, bottom of the screen. Red by default (most toasts are
   * errors); pass `{ good: true }` for good news.
   */
  function toast(message, options) {
    const node = $('toast');
    node.textContent = message;
    node.classList.toggle('is-good', Boolean(options && options.good));
    node.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      node.hidden = true;
    }, 4000);
  }

  function setText(id, text) {
    const node = $(id);
    if (node) node.textContent = text == null ? '' : String(text);
  }

  function setHidden(id, hidden) {
    const node = $(id);
    if (node) node.hidden = Boolean(hidden);
  }

  // --- countdowns -----------------------------------------------------------
  /**
   * Point a countdown element at an absolute deadline (server clock).
   * Pass null to blank it. The ticker below does the rendering, so nothing here
   * has to be re-run when a snapshot arrives.
   */
  function setDeadline(id, deadlineMs) {
    const node = $(id);
    if (!node) return;
    node.dataset.deadline = deadlineMs ? String(deadlineMs) : '';
    renderCountdown(node);
  }

  function renderCountdown(node) {
    const deadline = Number(node.dataset.deadline || 0);
    if (!deadline) {
      node.textContent = '—';
      node.className = 'countdown';
      return;
    }
    // Quiz.net.now() is the server's clock, so a wrong local clock can't skew
    // the displayed timer.
    const remainingMs = deadline - Quiz.net.now();
    const seconds = Math.max(0, Math.ceil(remainingMs / 1000));
    node.textContent =
      seconds >= 60
        ? `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
        : `${seconds}s`;
    node.className =
      'countdown' + (seconds === 0 ? ' is-done' : seconds <= 5 ? ' is-urgent' : '');
  }

  /** One interval drives every countdown on the page. */
  setInterval(() => {
    document.querySelectorAll('.countdown[data-deadline]').forEach(renderCountdown);
  }, 200);

  /** Seconds remaining until a deadline, on the server's clock. */
  function secondsLeft(deadlineMs) {
    if (!deadlineMs) return 0;
    return Math.max(0, Math.ceil((deadlineMs - Quiz.net.now()) / 1000));
  }

  /**
   * Render a ranked score list into an <ol>. Used by the host scoreboard, the
   * per-question scoreboard and the final leaderboard, so they always look and
   * sort the same.
   *
   * @param {HTMLElement} target
   * @param {Array<{id: string, name: string, score: number, rank?: number}>} entries
   *        already sorted; `rank` is used when present (the server computes it,
   *        sharing ranks on ties)
   * @param {string|null} youId highlight this player's row
   */
  function renderLeaderboard(target, entries, youId) {
    if (!entries || entries.length === 0) {
      replaceChildren(target, [el('li', { className: 'empty', text: 'No players.' })]);
      return;
    }
    replaceChildren(
      target,
      entries.map((entry, index) =>
        el('li', { className: entry.id === youId ? 'is-you' : '' }, [
          el('span', { className: 'rank', text: `${entry.rank || index + 1}.` }),
          el('span', { className: 'name', text: entry.name }),
          el('span', { className: 'score', text: String(entry.score) }),
        ])
      )
    );
  }

  /**
   * Sort players highest score first, ties alphabetically -- the same ordering
   * server/game/scoring.js#rankPlayers produces, for the in-progress
   * scoreboards the server doesn't pre-rank.
   */
  function sortByScore(players) {
    return (players || [])
      .slice()
      .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  }

  /**
   * sortByScore + a 1-based `rank`, shared on ties (two players on 200 are
   * both 1st, the next is 3rd) -- the same rule as server/game/scoring.js
   * #rankPlayers, for screens whose snapshot isn't pre-ranked.
   */
  function rankPlayers(players) {
    let lastScore = null;
    let lastRank = 0;
    return sortByScore(players).map((player, index) => {
      const rank = player.score === lastScore ? lastRank : index + 1;
      lastScore = player.score;
      lastRank = rank;
      return Object.assign({}, player, { rank });
    });
  }

  /** 1 -> "1st", 2 -> "2nd", 11 -> "11th", 22 -> "22nd". */
  function ordinal(n) {
    const mod100 = n % 100;
    if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
    return n + ({ 1: 'st', 2: 'nd', 3: 'rd' }[n % 10] || 'th');
  }

  /**
   * One-line description of a steal (snapshot.steal) for any screen.
   * `youId` personalises it ("You stole…", "…from you"); pass null for the host.
   * @returns {string} '' when there is no steal to describe
   */
  function describeSteal(steal, youId) {
    if (!steal) return '';
    const winner = steal.winnerId === youId ? 'You' : steal.winnerName;
    if (steal.status === 'choosing') {
      return steal.winnerId === youId
        ? 'You are choosing whether to steal…'
        : `${steal.winnerName} is choosing whether to steal…`;
    }
    switch (steal.outcome) {
      case 'stole': {
        const target = steal.targetId === youId ? 'you' : steal.targetName;
        const points = steal.amount === 1 ? '1 point' : `${steal.amount} points`;
        return `${winner} stole ${points} from ${target}!`;
      }
      case 'skipped':
        return `${winner} chose not to steal.`;
      case 'timeout':
        return `${winner} ran out of time — no steal.`;
      case 'disconnected':
        return `${steal.winnerName} left — no steal.`;
      default:
        return 'No steal this round.';
    }
  }

  /**
   * Lay out a 4x4 grid question (player input, host grading, results) with
   * its optional column/row headings. `renderCell(index)` returns the node for
   * cell 0..15 (row by row). Pure layout -- all behaviour lives in the caller.
   *
   * @param {{size: number, columnLabels: string[], rowLabels: string[]}} grid
   * @param {(index: number) => Node} renderCell
   * @returns {HTMLElement}
   */
  function buildGridBoard(grid, renderCell) {
    const size = (grid && grid.size) || 4;
    const columns = (grid && grid.columnLabels) || [];
    const rows = (grid && grid.rowLabels) || [];
    const hasRowLabels = rows.length > 0;
    const board = el('div', {
      className: 'grid-board' + (hasRowLabels ? ' has-row-labels' : ''),
      attrs: { role: 'table' },
    });
    if (columns.length > 0) {
      if (hasRowLabels) board.appendChild(el('span', { className: 'grid-corner' }));
      for (let c = 0; c < size; c += 1) {
        board.appendChild(
          el('span', { className: 'grid-heading grid-heading-col', text: columns[c] || '', attrs: { role: 'columnheader' } })
        );
      }
    }
    for (let r = 0; r < size; r += 1) {
      if (hasRowLabels) {
        board.appendChild(
          el('span', { className: 'grid-heading grid-heading-row', text: rows[r] || '', attrs: { role: 'rowheader' } })
        );
      }
      for (let c = 0; c < size; c += 1) board.appendChild(renderCell(r * size + c));
    }
    return board;
  }

  Quiz.ui = {
    describeSteal,
    buildGridBoard,
    $,
    el,
    replaceChildren,
    renderLeaderboard,
    sortByScore,
    rankPlayers,
    ordinal,
    showScreen,
    currentScreen,
    toast,
    setText,
    setHidden,
    setDeadline,
    secondsLeft,
  };
})((window.Quiz = window.Quiz || {}));
