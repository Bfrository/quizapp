/**
 * shared/text.js
 * -----------------------------------------------------------------------------
 * Text normalisation + input limits shared by server and client.
 *
 * Both sides use the SAME functions so that what the client validates is
 * exactly what the server enforces (the server never trusts the client, it
 * simply runs the same code again).
 *
 * Browser global: window.Quiz.TEXT
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.Quiz = root.Quiz || {};
    root.Quiz.TEXT = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  /** Hard input limits, enforced server-side. */
  const LIMITS = {
    DISPLAY_NAME_MAX: 24,
    ROOM_CODE_MAX: 32,
    PROMPT_MAX: 280,
    ANSWER_MAX: 200,
    OPTION_TEXT_MAX: 120,
    OPTIONS_MIN: 2,
    OPTIONS_MAX: 8,
    TIME_LIMIT_MIN_SECONDS: 5,
    TIME_LIMIT_MAX_SECONDS: 600,
  };

  /**
   * Canonical form used for case-insensitive answer matching.
   * Lower-cases, trims, and collapses runs of whitespace so that
   * "  The   Beatles " === "the beatles".
   */
  function normalizeAnswer(value) {
    return String(value == null ? '' : value)
      .trim()
      .toLowerCase()
      .replace(/\s+/g, ' ');
  }

  /**
   * Room codes are letters only and case-insensitive, so the canonical form is
   * lower-case with every non-letter stripped. This means players can type
   * "Brave-Otter", "BRAVEOTTER" or "brave otter" and all of them work.
   *
   * Accented letters are folded to plain ASCII first (é -> e, å -> a, plus the
   * Nordic letters that don't decompose: æ -> ae, ø -> o), so a code shown as
   * "LUR AUDITØR" can be typed as "lur auditør" or "lurauditor" -- both work,
   * even on a keyboard without ø.
   */
  function normalizeRoomCode(value) {
    return String(value == null ? '' : value)
      .toLowerCase()
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .replace(/æ/g, 'ae')
      .replace(/ø/g, 'o')
      .replace(/[^a-z]/g, '')
      .slice(0, LIMITS.ROOM_CODE_MAX);
  }

  /** Trim + clamp a free-text field. Returns '' for null/undefined. */
  function cleanText(value, maxLength) {
    return String(value == null ? '' : value).trim().slice(0, maxLength);
  }

  return { LIMITS, normalizeAnswer, normalizeRoomCode, cleanText };
});
