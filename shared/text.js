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
    // Largest single manual point change the host can make (either direction).
    SCORE_ADJUST_MAX: 100000,
    // 4x4 grid questions
    GRID_SIZE: 4,
    GRID_CELL_MAX: 60,
    GRID_LABEL_MAX: 40,
    GRID_POINTS_PER_CELL_DEFAULT: 25,
    GRID_POINTS_PER_CELL_MAX: 1000,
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

  // --- numbers (for "number" questions) --------------------------------------
  //
  // Accepted number formats: 42, -7, 2.5, 2,5 (comma decimal, as written in
  // Norway), and digit groups separated by spaces: 1 000 000. Note "1,000" is
  // therefore read as 1.0 -- a comma is always a decimal mark.
  const NUMBER = '[+-]?\\d[\\d \\u00a0\\u202f]*(?:[.,]\\d+)?';
  const NUMBER_RE = new RegExp('^\\s*(' + NUMBER + ')\\s*$');
  // A range is two numbers joined by -, –, —, "..", "to" or "til".
  const RANGE_RE = new RegExp(
    '^\\s*(' + NUMBER + ')\\s*(?:-|\\u2013|\\u2014|\\.\\.|\\bto\\b|\\btil\\b)\\s*(' + NUMBER + ')\\s*$',
    'i'
  );

  function toNumber(text) {
    const n = Number(text.replace(/[\s  ]/g, '').replace(',', '.'));
    return Number.isFinite(n) ? n : null;
  }

  /**
   * Parse a single number typed by a player.
   * @returns {number|null} null if it isn't a number
   */
  function parseNumber(value) {
    const match = NUMBER_RE.exec(String(value == null ? '' : value));
    return match ? toNumber(match[1]) : null;
  }

  /**
   * Parse a host's correct answer: one number ("42") or an inclusive range
   * ("70-90", "70 - 90", "70–90", "70 to 90", "-10 - -5"). Ends may be given in
   * either order.
   * @returns {{min: number, max: number}|null} null if it can't be read
   */
  function parseNumberOrRange(value) {
    const text = String(value == null ? '' : value);
    const single = parseNumber(text);
    if (single !== null) return { min: single, max: single };
    const match = RANGE_RE.exec(text);
    if (!match) return null;
    const a = toNumber(match[1]);
    const b = toNumber(match[2]);
    if (a === null || b === null) return null;
    return { min: Math.min(a, b), max: Math.max(a, b) };
  }

  /**
   * "70–90" for a range, "42" for a single number. A range with a negative end
   * is written "-10 to -5" ("-10–-5" is unreadable). Pass `decimalComma` to
   * write 2,5 instead of 2.5 (matching how the host typed it).
   */
  function formatNumberRange(min, max, decimalComma) {
    const fmt = (n) => (decimalComma ? String(n).replace('.', ',') : String(n));
    if (min === max) return fmt(min);
    return min < 0 || max < 0 ? `${fmt(min)} to ${fmt(max)}` : `${fmt(min)}–${fmt(max)}`;
  }

  return {
    LIMITS,
    normalizeAnswer,
    normalizeRoomCode,
    cleanText,
    parseNumber,
    parseNumberOrRange,
    formatNumberRange,
  };
});
