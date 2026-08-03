/**
 * public/js/identity.js
 * -----------------------------------------------------------------------------
 * THE CLIENT HALF OF RECONNECT HANDLING.
 *
 * Two things live in localStorage:
 *
 *   quiz.clientId  a random id minted once per browser and never changed. This
 *                  is the player's real identity as far as the server is
 *                  concerned -- socket ids change on every reconnect, this
 *                  doesn't, which is what lets a refresh restore a name+score.
 *
 *   quiz.session   { roomCode, role, name } -- where this browser currently is.
 *                  Written only once the server has confirmed the join, and
 *                  cleared when the server says the session is no longer valid.
 *
 * Clearing localStorage (or opening a private window) means becoming a brand
 * new person -- which is exactly how you simulate extra players in one browser.
 */
(function (Quiz) {
  const CLIENT_ID_KEY = 'quiz.clientId';
  const SESSION_KEY = 'quiz.session';

  /** Fall back to a manual UUID where crypto.randomUUID is unavailable. */
  function randomId() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return window.crypto.randomUUID();
    }
    const bytes = new Uint8Array(16);
    (window.crypto || {}).getRandomValues
      ? window.crypto.getRandomValues(bytes)
      : bytes.forEach((_, i) => (bytes[i] = Math.floor(Math.random() * 256)));
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  function read(key) {
    try {
      return window.localStorage.getItem(key);
    } catch (err) {
      // Private mode / storage disabled: the app still works, it just can't
      // survive a refresh.
      return null;
    }
  }

  function write(key, value) {
    try {
      window.localStorage.setItem(key, value);
    } catch (err) {
      /* ignore */
    }
  }

  let cachedClientId = null;

  /** @returns {string} this browser's stable id. */
  function clientId() {
    if (cachedClientId) return cachedClientId;
    let id = read(CLIENT_ID_KEY);
    if (!id) {
      id = randomId();
      write(CLIENT_ID_KEY, id);
    }
    cachedClientId = id;
    return id;
  }

  /** @returns {{roomCode: string|null, role: string|null, name: string|null}} */
  function getSession() {
    try {
      const parsed = JSON.parse(read(SESSION_KEY) || '{}');
      return {
        roomCode: parsed.roomCode || null,
        role: parsed.role || null,
        name: parsed.name || null,
      };
    } catch (err) {
      return { roomCode: null, role: null, name: null };
    }
  }

  /** Merge `patch` into the stored session. */
  function saveSession(patch) {
    const next = Object.assign(getSession(), patch);
    write(SESSION_KEY, JSON.stringify(next));
    return next;
  }

  /** Forget which room we're in (keeps clientId, so identity is stable). */
  function clearSession() {
    try {
      window.localStorage.removeItem(SESSION_KEY);
    } catch (err) {
      /* ignore */
    }
  }

  Quiz.identity = { clientId, getSession, saveSession, clearSession };
})((window.Quiz = window.Quiz || {}));
