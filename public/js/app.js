/**
 * public/js/app.js
 * -----------------------------------------------------------------------------
 * Bootstrap and routing. This file owns:
 *   - the landing / join-code / enter-name flow
 *   - handing every ROOM_SYNC snapshot to host.js or player.js
 *   - the connection + "host has gone" banners
 *   - deciding what to show on first load (fresh visit, QR scan, or a refresh
 *     of an in-progress game)
 *
 * Once a room has been joined, this file does almost nothing: the server's
 * snapshots drive the screens.
 */
(function (Quiz) {
  const EVENTS = Quiz.EVENTS;
  const ui = Quiz.ui;
  const identity = Quiz.identity;
  const { $ } = ui;

  /** Room code from a scanned QR link (`/?room=bravepanda`), if any. */
  let roomFromUrl = Quiz.TEXT.normalizeRoomCode(
    new URLSearchParams(window.location.search).get('room') || ''
  );

  /**
   * The most recent snapshot, kept even when it was ignored. A snapshot can
   * arrive a moment before the join completes (the server broadcasts the new
   * player list before acking `player:setName`), and without this the client
   * would wait for the next unrelated room change before drawing anything.
   */
  let lastSnapshot = null;

  const INVALID_SESSION_MESSAGES = {
    room_not_found: 'That room has closed.',
    room_closed: 'The host closed the room.',
    player_not_found: 'You were removed from that room.',
    not_host: 'Someone else is hosting that room.',
  };

  function init() {
    Quiz.host.init();
    Quiz.player.init();
    wireLandingAndForms();

    Quiz.net.connect({
      onConnect: () => {
        ui.setHidden('banner-offline', true);
        // A QR scan arrives with a room code and no session: validate the code
        // right away so the player only has to type a name.
        if (roomFromUrl && !identity.getSession().role) {
          Quiz.net.emit(EVENTS.PLAYER_JOIN_ROOM, { roomCode: roomFromUrl });
        }
      },
      onDisconnect: () => {
        ui.setHidden('banner-offline', false);
      },
    });

    registerServerEvents();
    chooseInitialScreen();
  }

  /** What the user sees before the first snapshot arrives. */
  function chooseInitialScreen() {
    const session = identity.getSession();
    if (session.roomCode && session.role) {
      // Mid-game refresh: SESSION_HELLO has already gone out on connect, so a
      // snapshot is on its way. Show nothing rather than flashing the landing
      // screen, with the banner explaining the wait.
      $('banner-offline').textContent = 'Restoring your game…';
      ui.setHidden('banner-offline', false);
      ui.showScreen('none');
      return;
    }
    if (roomFromUrl) {
      // Wait for JOIN_ACCEPTED, which will move us to the name screen.
      $('input-room-code').value = roomFromUrl.toUpperCase();
      ui.showScreen('screen-join-code');
      return;
    }
    ui.showScreen('screen-landing');
  }

  function wireLandingAndForms() {
    $('btn-host').addEventListener('click', () => {
      Quiz.net.emit(EVENTS.HOST_CREATE_ROOM, { clientId: identity.clientId() });
    });

    $('btn-join').addEventListener('click', () => {
      ui.showScreen('screen-join-code');
      $('input-room-code').focus();
    });

    $('form-join-code').addEventListener('submit', (event) => {
      event.preventDefault();
      const code = Quiz.TEXT.normalizeRoomCode($('input-room-code').value);
      if (!code) {
        ui.toast('Enter the room code.');
        return;
      }
      Quiz.net.emit(EVENTS.PLAYER_JOIN_ROOM, { roomCode: code });
    });

    $('form-join-name').addEventListener('submit', (event) => {
      event.preventDefault();
      const name = $('input-display-name').value.trim();
      if (!name) {
        ui.toast('Enter a display name.');
        return;
      }
      Quiz.net.emit(
        EVENTS.PLAYER_SET_NAME,
        { clientId: identity.clientId(), name },
        (response) => {
          if (!response || !response.ok) return; // the error toast is already on its way
          // Only NOW is the session worth persisting: the server has us in the
          // room, so a refresh can restore it.
          identity.saveSession({
            role: 'player',
            roomCode: response.roomCode,
            name: response.name,
          });
          Quiz.player.reset();
          // Draw immediately from the snapshot that arrived just before this
          // ack, rather than waiting for the next room change.
          if (lastSnapshot && lastSnapshot.role === 'player') renderSnapshot(lastSnapshot);
        }
      );
    });

    document.querySelectorAll('[data-back]').forEach((button) => {
      button.addEventListener('click', () => ui.showScreen(button.dataset.back));
    });

    $('btn-restart').addEventListener('click', () => {
      identity.clearSession();
      // Drop any ?room= so a reload doesn't rejoin the old room.
      window.location.href = window.location.pathname;
    });
  }

  /** Hand a snapshot to whichever renderer owns this role. */
  function renderSnapshot(snapshot) {
    ui.setHidden('banner-offline', true);
    $('banner-offline').textContent = 'Reconnecting…';

    if (snapshot.role === 'host') {
      ui.setHidden('banner-host-gone', true);
      Quiz.host.render(snapshot);
    } else {
      // Players are told when the host drops, since nothing can progress
      // without them -- but the room is kept alive server-side.
      ui.setHidden('banner-host-gone', snapshot.hostConnected);
      Quiz.player.render(snapshot);
    }
  }

  function registerServerEvents() {
    /** The main event: a full role-filtered room snapshot. */
    Quiz.net.on(EVENTS.ROOM_SYNC, (snapshot) => {
      Quiz.net.noteServerTime(snapshot.serverTime);
      lastSnapshot = snapshot;

      // Sockets are attached to the room while the player is still typing their
      // name, so ignore snapshots until the join is actually complete.
      if (snapshot.role === 'player' && !identity.getSession().role) return;

      renderSnapshot(snapshot);
    });

    /** Reply to HOST_CREATE_ROOM. */
    Quiz.net.on(EVENTS.ROOM_CREATED, (payload) => {
      identity.saveSession({ role: 'host', roomCode: payload.roomCode, name: null });
      Quiz.host.reset();
    });

    /** The room code was valid -- ask for a display name. */
    Quiz.net.on(EVENTS.JOIN_ACCEPTED, (payload) => {
      // The server remembers which room this socket is joining, so the name
      // form doesn't need to carry the code.
      ui.setText('join-room-label', payload.roomCode.toUpperCase());
      const previousName = identity.getSession().name;
      if (previousName) $('input-display-name').value = previousName;
      ui.showScreen('screen-join-name');
      $('input-display-name').focus();
    });

    /**
     * The session is over: it couldn't be restored, or the room was closed
     * (by the host, or by the idle-room janitor) -- start over cleanly.
     */
    Quiz.net.on(EVENTS.SESSION_INVALID, (payload) => {
      const reason = payload && payload.reason;
      const wasHost = identity.getSession().role === 'host';
      identity.clearSession();
      Quiz.host.reset();
      Quiz.player.reset();
      ui.setHidden('banner-offline', true);
      ui.setHidden('banner-host-gone', true);
      // A QR-scan URL (?room=...) would otherwise try to rejoin the dead room
      // on the next refresh -- or on the next socket reconnect.
      if (window.location.search) {
        window.history.replaceState(null, '', window.location.pathname);
      }
      roomFromUrl = '';
      ui.toast(
        wasHost && reason === 'room_closed'
          ? 'Room closed.'
          : INVALID_SESSION_MESSAGES[reason] || 'Your session has ended.'
      );
      ui.showScreen('screen-landing');
    });

    /** Anything the server wants the user to know about. */
    Quiz.net.on(EVENTS.ERROR_MESSAGE, (payload) => {
      ui.toast((payload && payload.message) || 'Something went wrong.');
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})((window.Quiz = window.Quiz || {}));
