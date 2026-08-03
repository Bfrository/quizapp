/**
 * public/js/net.js
 * -----------------------------------------------------------------------------
 * The Socket.io connection, plus clock synchronisation.
 *
 * Socket.io reconnects on its own; all this module adds is re-sending
 * SESSION_HELLO on every (re)connect, which is what makes a dropped connection
 * or a page refresh transparently restore the session (see identity.js).
 *
 * Clock sync: snapshots carry the server's `serverTime`. We keep the offset
 * between that and the local clock so countdowns can be rendered against the
 * server's idea of "now" -- a player whose device clock is minutes off still
 * sees the correct remaining time.
 */
(function (Quiz) {
  const EVENTS = Quiz.EVENTS;

  let socket = null;
  let serverTimeOffset = 0;

  /**
   * Connect and start announcing our session on every connect.
   * @param {{onConnect?: Function, onDisconnect?: Function}} hooks
   */
  function connect(hooks) {
    const handlers = hooks || {};
    socket = window.io();

    socket.on('connect', () => {
      sendHello();
      if (handlers.onConnect) handlers.onConnect();
    });

    socket.on('disconnect', (reason) => {
      if (handlers.onDisconnect) handlers.onDisconnect(reason);
    });

    return socket;
  }

  /**
   * Tell the server who we are and, if we have one, which session to restore.
   * Safe to call at any time; the server treats it as idempotent.
   */
  function sendHello() {
    const session = Quiz.identity.getSession();
    socket.emit(EVENTS.SESSION_HELLO, {
      clientId: Quiz.identity.clientId(),
      roomCode: session.roomCode || undefined,
      role: session.role || undefined,
    });
  }

  function on(event, handler) {
    socket.on(event, handler);
  }

  /**
   * @param {string} event
   * @param {object} [payload]
   * @param {Function} [ack] called with the server's reply
   */
  function emit(event, payload, ack) {
    if (!socket || !socket.connected) {
      Quiz.ui.toast('No connection — trying to reconnect…');
      return;
    }
    socket.emit(event, payload || {}, ack);
  }

  /** Record the server's clock from a snapshot. */
  function noteServerTime(serverTime) {
    if (typeof serverTime === 'number') serverTimeOffset = serverTime - Date.now();
  }

  /** @returns {number} the current time on the SERVER's clock. */
  function now() {
    return Date.now() + serverTimeOffset;
  }

  function isConnected() {
    return Boolean(socket && socket.connected);
  }

  Quiz.net = { connect, on, emit, sendHello, noteServerTime, now, isConnected };
})((window.Quiz = window.Quiz || {}));
