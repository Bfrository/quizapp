/**
 * server/config.js
 * -----------------------------------------------------------------------------
 * Every tunable number in one place. Override any of them with environment
 * variables (see README) -- no code changes needed for local experiments.
 */

function intFromEnv(name, fallback) {
  const raw = process.env[name];
  if (raw == null || raw === '') return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : fallback;
}

module.exports = {
  /** HTTP port. */
  PORT: intFromEnv('PORT', 3000),

  /**
   * Base URL encoded into the QR code, e.g. "http://192.168.1.42:3000".
   * Leave unset and the server guesses it from the host's request headers --
   * which yields "localhost" and therefore a QR code that phones cannot use.
   * Set this when you want to play on a phone over your LAN.
   */
  PUBLIC_BASE_URL: process.env.PUBLIC_BASE_URL || null,

  /** Number of words joined together to form a room code (2 => "bravepanda"). */
  ROOM_CODE_WORD_COUNT: intFromEnv('ROOM_CODE_WORD_COUNT', 2),

  /** How many times to retry when a generated room code is already taken. */
  ROOM_CODE_MAX_ATTEMPTS: 50,

  /** Flat points for a correct answer. See server/game/scoring.js. */
  POINTS_PER_CORRECT_ANSWER: intFromEnv('POINTS_PER_CORRECT_ANSWER', 100),

  /** Can players still join once the quiz has started? They begin on 0 points. */
  ALLOW_LATE_JOIN: process.env.ALLOW_LATE_JOIN !== 'false',

  /**
   * How long a room survives with nobody connected before the janitor deletes
   * it. Generous by default so a host can reboot their laptop mid-quiz.
   */
  ROOM_IDLE_TTL_MS: intFromEnv('ROOM_IDLE_TTL_MS', 30 * 60 * 1000),

  /** How often the janitor sweeps for abandoned rooms. */
  ROOM_SWEEP_INTERVAL_MS: 60 * 1000,

  /**
   * Grace period added to every server-side question timer to absorb clock
   * skew and network latency, so a player's answer that landed "just in time"
   * on their screen is still accepted.
   */
  ANSWER_GRACE_MS: intFromEnv('ANSWER_GRACE_MS', 750),

  /**
   * How long the first correct answerer has to pick a steal target on a
   * question with `stealEnabled`. Expiry counts as "no steal".
   */
  STEAL_TIME_LIMIT_SECONDS: intFromEnv('STEAL_TIME_LIMIT_SECONDS', 15),

  /** Max Socket.io message size. Drawings travel as PNG data URLs, so ~5 MB. */
  MAX_SOCKET_MESSAGE_BYTES: intFromEnv('MAX_SOCKET_MESSAGE_BYTES', 5 * 1024 * 1024),
};
