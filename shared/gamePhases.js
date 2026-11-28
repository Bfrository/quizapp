/**
 * shared/gamePhases.js
 * -----------------------------------------------------------------------------
 * The room's finite state machine. Both server and client read the phase from
 * the room snapshot; the client picks which screen to show purely from it.
 *
 * Phase transitions (all driven by the server; host actions and timers trigger them):
 *
 *   LOBBY
 *     |  host creates a question
 *     v
 *   QUESTION_ACTIVE  ......... players answer (or draw, for drawing questions)
 *     |  timer expires OR host locks
 *     |
 *     +-- auto-graded types --> QUESTION_RESULTS
 *     |       |
 *     |       +-- if the question has `stealEnabled`, someone answered
 *     |           correctly and there is a valid target:
 *     |           STEAL ........ the FIRST correct player may take points
 *     |             |            from another player (or skip)
 *     |             |  choice made / 10 s timeout / winner disconnects
 *     |             v
 *     |           QUESTION_RESULTS
 *     |
 *     +-- drawing type -------> DRAWING_GUESSING ... players guess someone
 *                                 |  timer expires OR host locks   else's drawing
 *                                 v
 *                               HOST_REVIEW ........ host manually marks each
 *                                 |  host reveals    guess correct/incorrect
 *                                 v
 *                               QUESTION_RESULTS
 *
 *   QUESTION_RESULTS
 *     |  host: next question --> LOBBY (question builder again)
 *     |  host: end quiz -------> FINISHED
 *     v
 *   FINISHED ................. final ranked leaderboard, room is read-only
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.Quiz = root.Quiz || {};
    root.Quiz.PHASES = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  return {
    LOBBY: 'lobby',
    QUESTION_ACTIVE: 'question_active',
    DRAWING_GUESSING: 'drawing_guessing',
    HOST_REVIEW: 'host_review',
    STEAL: 'steal',
    QUESTION_RESULTS: 'question_results',
    FINISHED: 'finished',
  };
});
