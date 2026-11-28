# Quiz — live host-driven multiplayer quiz game

A Kahoot/Jackbox-style quiz where the **host makes up the questions live**, one at a
time, and pushes each one to everyone's phone in real time. Node.js + Socket.io on
the back, plain HTML/CSS/JS on the front, all state in memory.

This is a **v1 scaffold meant to be extended**. It is structured for that: game rules
live in one module, persistence sits behind a six-method interface, question types are
a registry, and scoring is a single function. See [Future Extensions](#future-extensions)
for what was deliberately left out.

---

## Table of contents

- [Run it locally](#run-it-locally)
- [Testing with multiple browser tabs](#testing-with-multiple-browser-tabs)
- [Playing on real phones](#playing-on-real-phones)
- [Architecture](#architecture)
- [The socket event flow](#the-socket-event-flow)
- [Game phases](#game-phases)
- [How to add a new question type](#how-to-add-a-new-question-type)
- [How scoring works](#how-scoring-works)
- [How reconnect handling works](#how-reconnect-handling-works)
- [Where the word lists live](#where-the-word-lists-live)
- [Swapping in a database](#swapping-in-a-database)
- [Configuration](#configuration)
- [Future Extensions](#future-extensions)

---

## Run it locally

Requires **Node.js 18 or newer** (uses `crypto.randomInt`, `node --watch`).

```bash
npm install
npm start          # http://localhost:3000
npm run dev        # same, but restarts on file changes
```

Then open <http://localhost:3000>.

There is a `GET /health` endpoint returning uptime and the number of live rooms, handy
when you want to check the server is up without opening the UI.

### Automated check

With the server running, in a second terminal:

```bash
npm run smoke
```

[`scripts/smoke-test.js`](scripts/smoke-test.js) drives a host and two players as real
Socket.io clients through 50 assertions: every question type, case-insensitive matching,
the "never your own drawing" shuffle, manual grading (including the host changing their
mind), player *and* host reconnect, the auto-lock timer, the steal phase, and the snapshot boundary — it
asserts that correct answers and `correct` option flags never reach a player. Run it
after touching anything in `server/`.

Unit tests (no server needed) live in [`test/`](test/) and drive `gameState` directly:

```bash
npm test
```

---

## Testing with multiple browser tabs

Every browser gets a random `clientId` stored in `localStorage`, and that id **is** the
player identity. So two tabs in the same browser profile are the *same* player — which
is what makes refresh-to-reconnect work, and also what you have to work around when
simulating a crowd on one machine.

**To simulate N different players on one machine, each one needs its own storage:**

| Approach | How |
| --- | --- |
| Incognito / private windows | One window per player. Note that *all tabs in one incognito window share storage*, so use a separate window per player (Chrome: `Ctrl+Shift+N` twice gives you two windows). |
| Different browsers | Chrome + Firefox + Edge = three players. |
| Chrome profiles | `chrome://settings/manageProfile` → separate profiles, one per player. |
| Clear storage per tab | DevTools → Application → Local Storage → delete `quiz.clientId` and `quiz.session`, then reload. That tab becomes a brand new player. |

### A full run-through

1. **Host:** normal window → <http://localhost:3000> → **Host a Quiz**. You get a room
   code like `BRAVE PANDA` and a QR code.
2. **Players:** open two incognito *windows* → <http://localhost:3000> → **Join a Quiz**
   → type the code (any casing, spaces and hyphens are ignored) → enter a name.
   They appear in the host's player list instantly.
3. **Single answer:** on the host, pick *Single answer*, type a question and the correct
   answer, set 20 seconds, **Ask this question**. Both players get it; answers are
   matched case-insensitively. Watch the host's ✓ ticks appear live. Let the timer run
   out or hit **Close answers now**.
4. **Feedback:** each player sees correct/incorrect, the right answer, points gained and
   their running total. The host sees who answered what, plus the scoreboard.
   → **Next question**.

   **Manual points:** back in the lobby, press **± Points** on the Players card. Each
   player gets **−50** / **+50** buttons and **Custom** for any amount (Add or
   Subtract). The player sees a "The host gave you +50 points!" notice. Scores never
   go below 0. Only available while you're choosing the next question.
5. **Options:** pick *Options*, fill in 3–4 options, tick **two** of them as correct.
   Players now get multi-select with a confirm button (tick exactly one option instead
   and it becomes single-choice, submitting on tap).

   **Number:** pick *Number (exact or range)* and type `70-90` as the correct answer
   (the field echoes "any number from 70 to 90"). Answer `70`, `85` and `90,5` from the
   players: the first two are correct (ends are included), the last is not. One number
   (`42`) means exactly that number. Ranges can also be written `70 - 90`, `70 to 90`
   or `70 til 90`; decimals take a dot or a comma.

   **4×4 grid:** pick *4×4 grid (you grade)*. Optionally type column headings
   (`Capital`, `River`, `Animal`, `Food`) and row headings (`A`–`D`), and set points per
   correct cell (default 25). There is no answer key. Players fill 16 text cells; the
   grid saves itself as they type and again just before time runs out. When answers
   close, the host lands on **Grade the grids**: tap every correct cell (it turns
   green), or use **All correct** / **None**, and optionally type a total to override.
   **Show results to players** shows each player their own grid with the verdicts.
6. **Drawing:** pick *Drawing + guess*, set drawing time 40s and guessing time 30s.
   Each player gets a *different* secret word and a canvas. Draw with the mouse (or a
   finger on a phone) and press **Send drawing** — or just keep drawing, it auto-sends
   just before time runs out.
7. **Guessing:** drawings are shuffled so **nobody ever gets their own**. Each player
   types what they think the drawing is.
8. **Grading:** the host now sees a card per guess with the drawing, the word it was
   meant to be, and the guess — mark each **Correct** or **Incorrect** (optionally
   typing a custom point value first), then **Show results to players**.
9. **Results:** each player sees the drawing they guessed, the real word, their guess,
   the verdict, *and* how their own drawing was read by others.
10. **Finish:** **End quiz & show final scores** → everyone gets the ranked leaderboard.

### Reliability checks worth doing

- **Player refresh mid-question** (`F5`): comes back to the same question with the same
  countdown, name and score intact.
- **Player closes the tab and returns** to `http://localhost:3000`: restored
  automatically — no code or name to re-enter.
- **Host refresh mid-question:** the room survives, players never notice.
- **Kill the server (`Ctrl+C`) and restart it:** clients show *Reconnecting…*, then
  *That room has closed* and return to the landing screen — state is in memory only,
  so this is expected (see [Swapping in a database](#swapping-in-a-database)).
- **Host closes their laptop lid:** players see an amber *host lost connection* banner;
  when the host returns the banner disappears and the game continues.

---

## Playing on real phones

The QR code encodes whatever origin the server thinks it is on. Opened via
`localhost`, that's a URL a phone cannot reach. Start the server with an explicit LAN
base URL instead — the console prints the candidates on startup:

```powershell
# PowerShell
$env:PUBLIC_BASE_URL="http://192.168.1.42:3000"; npm start
```

```bash
# bash / zsh
PUBLIC_BASE_URL=http://192.168.1.42:3000 npm start
```

Phones must be on the same Wi-Fi, and Windows may prompt to allow Node through the
firewall on the private network. The QR code points at `/?room=<code>`, so scanning it
skips the code entry and goes straight to "what should we call you?".

---

## Architecture

```
quizapp/
├── server/
│   ├── index.js               Express static hosting + Socket.io bootstrap. Thin.
│   ├── config.js              Every tunable number, all env-overridable.
│   ├── state/
│   │   ├── gameState.js       ★ ALL game state mutations. The heart of the app.
│   │   ├── store.js           ★ Persistence seam (in-memory Map today).
│   │   └── room.js            Room/Player/Question data model + pure read helpers.
│   ├── game/
│   │   ├── scoring.js         ★ The only place points are calculated.
│   │   ├── grading.js         Is this answer correct? One grader per question type.
│   │   ├── roomCodes.js       Word-list room code generation.
│   │   └── drawingRounds.js   Secret-word handout + "never your own drawing" shuffle.
│   ├── sockets/
│   │   ├── index.js           Connection lifecycle, session restore, broadcasting.
│   │   ├── hostHandlers.js    Events only the host may send.
│   │   ├── playerHandlers.js  Events players send.
│   │   └── sync.js            ★ Room → role-filtered snapshot. The security boundary.
│   ├── util/joinLink.js       Join URL + QR code generation.
│   └── data/
│       ├── roomCodeWords.js   ★ Word list 1: room codes.
│       └── drawingWords.js    ★ Word list 2: drawing prompts.
├── shared/                    Loaded by BOTH server (require) and browser (<script>)
│   ├── events.js              ★ Every socket event name + the flow documented.
│   ├── questionTypes.js       ★ Question type registry + draft validation.
│   ├── gamePhases.js          The room state machine.
│   └── text.js                Input limits + normalisation (case-insensitive matching).
└── public/
    ├── index.html             All screens; exactly one visible at a time.
    ├── css/styles.css         Mobile-first, no framework.
    └── js/
        ├── app.js             Bootstrap, landing/join flow, snapshot routing.
        ├── net.js             Socket connection + server clock sync.
        ├── identity.js        ★ localStorage clientId + session (reconnect).
        ├── ui.js              DOM helpers, screens, toasts, countdown ticker.
        ├── host.js            Host UI: builder, live tracking, grading, scoreboard.
        ├── player.js          Player UI: answering, drawing, guessing, feedback.
        └── drawing.js         Drawing board: tools, palette, brush size, undo/redo.
```

Three ideas hold it together:

**1. The server is the only source of truth.** Clients render; they never decide
anything. Timers are absolute server timestamps, answers are graded server-side, and
the client's copy of the validation logic is a convenience that the server re-runs.

**2. Everything is one snapshot.** Almost all server→client traffic is a single event,
`room:sync`, carrying a full role-filtered picture of the room. Clients are a pure
function of the last snapshot they received. That is what makes reconnect trivial (a
returning client just gets the current snapshot) and what stops clients from drifting
out of sync by missing an incremental update.

**3. One-way data flow.**

```
client emit → handler (sockets/) → one gameState mutation
                                         │
                          gameState emits 'roomChanged'
                                         │
                            sync.broadcastRoom(io, room)
                                         ▼
                    every socket in the room receives room:sync
```

Handlers never broadcast and never mutate state directly. Add a mutation to
`gameState.js` and it is broadcast automatically — there is no second place to remember.

### Separation of concerns

| Concern | Where |
| --- | --- |
| Room management | `server/state/gameState.js` (create/join/restore) + `store.js` |
| Game state & scores | `server/state/gameState.js` — the *only* mutator |
| Scoring policy | `server/game/scoring.js` |
| Correctness policy | `server/game/grading.js` |
| Socket event handlers | `server/sockets/hostHandlers.js`, `playerHandlers.js` |
| What each role may see | `server/sockets/sync.js` |
| Shared constants | `shared/` — served to the browser over HTTP, so there is one copy |
| Client rendering | `public/js/host.js`, `player.js` |

---

## The socket event flow

Full annotated list in [`shared/events.js`](shared/events.js). Never hard-code an event
string anywhere else — import it from there.

### Client → server

| Event | Payload | Who | Effect |
| --- | --- | --- | --- |
| `session:hello` | `{clientId, roomCode?, role?}` | everyone, on every connect | registers identity; with a room code, attempts session restore |
| `host:createRoom` | `{clientId}` | host | creates a room → replies `room:created` |
| `host:createQuestion` | `{draft}` | host | validates the draft and starts the question |
| `host:lockQuestion` | — | host | closes answering early |
| `host:lockGuessing` | — | host | closes drawing-guessing early |
| `host:gradeGuess` | `{guesserId, correct, points?}` | host | manual grading of one drawing guess |
| `host:gradeGrid` | `{playerId, marks, points?}` | host | grade one player's 4×4 grid: `marks` is all 16 cells (true = correct); `points` overrides the total, `null` clears the override |
| `host:revealResults` | — | host | ends review → per-question results |
| `host:nextQuestion` | — | host | results → question builder |
| `host:endQuiz` | — | host | → final leaderboard |
| `host:closeRoom` | — | host | lobby only: deletes the room; everyone gets `session:invalid` (`room_closed`) |
| `host:adjustScore` | `{playerId, amount}` | host | lobby only: add (`amount > 0`) or take away points by hand; a score never goes below 0 |
| `player:joinRoom` | `{roomCode}` | player | validates the code → replies `join:accepted` |
| `player:setName` | `{clientId, name}` | player | completes the join |
| `player:submitAnswer` | `{questionId, value}` | player | text answer, or an array of option ids |
| `player:submitDrawing` | `{questionId, imageData}` | player | PNG data URL |
| `player:submitGuess` | `{questionId, guess}` | player | guess about someone else's drawing |
| `player:stealChoice` | `{questionId, targetId}` | steal winner | `STEAL` phase only; `targetId: null` = don't steal. Final |

Answers, drawings and guesses can all be **resubmitted** until the phase closes; only
the last one counts. A steal choice is the exception: the first valid one is final.

### Server → client

| Event | Payload | Meaning |
| --- | --- | --- |
| `room:sync` | full role-filtered snapshot | **the** event; sent on every state change and on (re)connect |
| `room:created` | `{roomCode, joinUrl, qrDataUrl}` | reply to `host:createRoom` |
| `join:accepted` | `{roomCode}` | code was valid; now ask for a name |
| `session:invalid` | `{reason}` | stored session can't be restored — clear localStorage and restart |
| `error:message` | `{code, message}` | human-readable, safe to toast |

Every client→server event also accepts an optional ack callback, so the caller can
await a result:

```js
socket.emit(EVENTS.HOST_CREATE_QUESTION, { draft }, (res) => {
  if (!res.ok) console.warn(res.errors);
});
```

### Two views of every room

`sync.js` builds a different snapshot per role, and this is the app's security
boundary: **if a field isn't in the player snapshot, it never reaches a player's
browser.**

- The **host** snapshot has everything: correct answers, who has answered what, the
  drawings, the guesses awaiting grading.
- The **player** snapshot has only what that one player may know. Correct answers are
  withheld while a question is open, `correct` flags are stripped from options, other
  players' answers are never included, and a player is never sent their own drawing to
  guess at (nor the word behind the drawing they *are* guessing).

---

## Game phases

Defined in [`shared/gamePhases.js`](shared/gamePhases.js). The client picks which screen
to show purely from the phase, which is why a refresh always lands in the right place.

```
LOBBY ──host creates a question──> QUESTION_ACTIVE
                                        │ timer expires or host closes
                    ┌───────────────────┴────────────────────┐
        auto-graded │                                        │ drawing
                    ▼                                        ▼
            QUESTION_RESULTS <──host reveals── HOST_REVIEW <──┴─ DRAWING_GUESSING
                    │                                            (timer/host closes)
      ┌─────────────┴──────────────┐
      │ next question              │ end quiz
      ▼                            ▼
    LOBBY                       FINISHED
```

`LOBBY` doubles as the waiting room *and* the between-questions question builder — from
a player's point of view both are "waiting for the host", so they share a phase.

### The steal phase

Auto-graded questions can have **Allow steal** ticked in the builder (`stealEnabled`
on the question; off by default, and anything other than a literal `true` counts as
off). The checkbox stays ticked between questions, so ticking it once turns steal on
for the rest of the quiz until it's unticked. Drawing questions don't support it.

When such a question locks, the server inserts a `STEAL` phase between grading and
`QUESTION_RESULTS`:

```
QUESTION_ACTIVE ──lock──> (grade) ──> STEAL ──choice / 15 s / winner leaves──> QUESTION_RESULTS
```

- **Winner:** the player whose graded answer was correct and arrived *first* by server
  time (`answer.submittedAt`, tie-broken by server arrival order `answer.seq`). Answers
  can be changed until the lock; changing re-times your answer.
- **Targets:** every *other* player who is still in the room, connected, and has more
  than 0 points. If there is no winner, the winner is already offline, or there are no
  targets, the phase is skipped entirely.
- **Amount:** half the question's base value, halves rounded up (100 → 50, 25 → 13),
  clamped to what the target actually has. The winner gains exactly what was taken.
  See `stealAmountFor` / `clampSteal` in `server/game/scoring.js`.
- **Ending it:** the winner picks a target or "Don't steal" (final), or
  `STEAL_TIME_LIMIT_SECONDS` (15) runs out, or the winner disconnects. The last two
  mean no steal. Every exit goes through `gameState.resolveSteal`, which runs at most
  once per question.
- **Scores stay derived:** the steal is stored on the question (`question.steal`) and
  `recomputeScores` replays it in question order.

---

## How to add a new question type

Say you want `TRUE_FALSE`. Five small edits, all guided by the registry:

**1. `shared/questionTypes.js`** — add the id and a definition:

```js
const QUESTION_TYPES = { /* ... */ TRUE_FALSE: 'true_false' };

[QUESTION_TYPES.TRUE_FALSE]: {
  id: QUESTION_TYPES.TRUE_FALSE,
  label: 'True or false',
  description: 'Players choose True or False.',
  autoGraded: true,        // false ⇒ routed through the host's HOST_REVIEW screen
  hasGuessPhase: false,    // true  ⇒ gets a second "guess someone else's" phase
  answerKind: 'options',   // which player widget to render
  validateDraft(draft) {
    const errors = [];
    if (draft.correctAnswer !== 'true' && draft.correctAnswer !== 'false') {
      errors.push('Pick true or false.');
    }
    return { errors, data: { correctAnswer: draft.correctAnswer } };
  },
},
```

`validateDraft` returns sanitised `data` that is copied onto the stored question, and it
runs on **both** client (instant feedback) and server (the actual rule) — you only write
it once.

**2. `server/game/grading.js`** — add a grader:

```js
[QUESTION_TYPES.TRUE_FALSE](question, value) {
  return normalizeAnswer(value) === normalizeAnswer(question.correctAnswer);
},
```

Return `true`/`false` to auto-grade, or `null` to hand it to the host for manual grading.
Also extend `describeCorrectAnswer` if you want a nice "the answer was…" line.

**3. `public/index.html`** — add a fields block for the host's builder. Visibility is
automatic based on the `data-for-type` attribute:

```html
<div class="type-fields" data-for-type="true_false" hidden>
  <label class="field">
    <span class="field-label">Correct answer</span>
    <select class="input" id="q-true-false">
      <option value="true">True</option>
      <option value="false">False</option>
    </select>
  </label>
</div>
```

**4. `public/js/host.js`** — one branch in `collectDraft()`:

```js
} else if (type === TYPES.TRUE_FALSE) {
  draft.correctAnswer = $('q-true-false').value;
}
```

**5. `public/js/player.js`** — only if you introduced a new `answerKind`. Reusing
`'text'`, `'options'` or `'canvas'` means there is nothing to do; otherwise add a branch
to `buildAnswerArea` that emits `PLAYER_SUBMIT_ANSWER`.

The type picker in the host UI is generated from the registry, so it updates itself.
Nothing in `gameState.js` needs to change unless your type needs a *new phase*.

---

## How scoring works

**One function, one file:** [`server/game/scoring.js`](server/game/scoring.js). v1 awards
a flat `POINTS_PER_CORRECT_ANSWER` (default 100) per correct answer, nothing else.

```js
function scoreAnswer({ question, answer, isCorrect, player, room }) {
  if (!isCorrect) return 0;
  return config.POINTS_PER_CORRECT_ANSWER;
}
```

Every input a smarter scheme might need is already passed in, so switching to
time-based or weighted scoring is a change to this one function:

```js
// speed bonus: full points instantly, half points at the buzzer
const elapsed = answer.submittedAt - question.startedAt;
const factor  = 1 - 0.5 * Math.min(1, elapsed / (question.timeLimitSeconds * 1000));
return Math.round(config.POINTS_PER_CORRECT_ANSWER * factor);
```

Two other pieces:

- `scoreManualGrade({question, grade})` — drawing guesses. The host may type a custom
  point value; blank means the standard amount. Points go to the **guesser**.
- `rankPlayers(players)` — highest first, ties broken alphabetically so the leaderboard
  doesn't jitter between renders. Tied players share a rank number.

**Scores are derived, never incremented.** Points are recorded on the individual
answer/guess (`answer.pointsAwarded`), and `gameState.recomputeScores()` sums them into
`player.score` after anything changes. That is what makes it safe for a host to change
their mind while grading, and it means double-counting is structurally impossible.
`player.score` is a cache — the awarded points are the truth.

---

## How reconnect handling works

The rule: **`socket.id` is never an identity.** It changes on every reconnect. The
identity is a `clientId` the browser mints once and keeps.

**Client side** ([`public/js/identity.js`](public/js/identity.js)) — two localStorage keys:

| Key | Contents | Lifetime |
| --- | --- | --- |
| `quiz.clientId` | a random UUID | forever (this browser *is* this player) |
| `quiz.session` | `{roomCode, role, name}` | written when the server confirms the join, cleared when the server says the session is dead |

**On every connect** (`net.js`), the client sends `session:hello` with its `clientId`
plus the stored room and role. Socket.io handles the reconnect attempts itself; this
module just re-announces afterwards. Then:

- **Success** → `gameState.restoreSession()` flips the player/host back to `connected`,
  and the client receives a snapshot. Because a snapshot is a *complete* description of
  the room, the client is instantly back on the right screen — mid-question, mid-drawing,
  mid-results — with name, score and countdown intact.
- **Failure** → `session:invalid` with a reason. The client clears its session, toasts a
  human explanation ("That room has closed") and returns to the landing screen.

**Server side:**

- Players are keyed by `clientId` in `room.players`. Disconnecting sets
  `connected: false` and *nothing else* — name, score and answers all stay. The host's
  player list shows them greyed out as "reconnecting…".
- The **host** gets the same treatment, deliberately: the room survives a host
  disconnect because the whole game depends on them. Players see an amber banner and
  the game pauses (only the host can advance a phase). When the host returns, the banner
  clears and play continues. A host refresh mid-question is invisible to players.
- **Timers survive too**, because a question stores an absolute `endsAt` timestamp
  rather than a remaining duration. A reconnecting client renders the countdown from
  that, and the server's own `setTimeout` to lock the question is unaffected. Snapshots
  also carry `serverTime`, and clients offset every countdown by the difference against
  their own clock — so a device with a wrong clock still shows the right timer.
- **Multiple tabs** of the same client are handled: disconnect only marks someone absent
  if no *other* socket with that `clientId` is still connected.
- **Abandoned rooms** are swept by a janitor (`gameState.startJanitor`) once nobody has
  been connected for `ROOM_IDLE_TTL_MS` (default 30 minutes) — long enough for a host
  to reboot mid-quiz. Occupants of a closed room get `session:invalid`.
- **Late joiners** are allowed by default (`ALLOW_LATE_JOIN`), starting on 0 points; if
  they walk into a live drawing round they are dealt a secret word on arrival.
- Duplicate display names are de-duplicated (`Sam` → `Sam (2)`), and the client is told
  the name it actually ended up with.

Answers are accepted for `ANSWER_GRACE_MS` (default 750ms) past the deadline, so an
answer sent while the player's screen still showed time left isn't lost to latency.

---

## Where the word lists live

Two separate lists, both placeholders meant to be expanded or replaced:

**1. Room codes — [`server/data/roomCodeWords.js`](server/data/roomCodeWords.js)**

`ADJECTIVES` + `NOUNS`, combined into codes like `bravepanda` (displayed as
`BRAVE PANDA`). Codes are **letters only and case-insensitive**, so every entry must be
plain `a-z` — no spaces, hyphens or accents. 24 × 26 words gives 624 two-word
combinations; add more if you ever run many concurrent rooms. Keep them short and easy
to say out loud. Set `ROOM_CODE_WORD_COUNT=3` for `bravepandarocket`.

**2. Drawing prompts — [`server/data/drawingWords.js`](server/data/drawingWords.js)**

The pool of secret words for drawing rounds. These are only ever shown to humans, so
spaces are fine (`ice cream`). Every consumer goes through one function:

```js
function drawWords(count) { /* ... */ }   // returns `count` words, avoiding repeats
```

To load words from a file, database or API, replace that function's body (or point
`POOL` at your own array) — its only caller is
[`server/game/drawingRounds.js`](server/game/drawingRounds.js), so nothing else changes.
Making it async would mean awaiting it in `assignWords`.

---

## Swapping in a database

[`server/state/store.js`](server/state/store.js) is the seam. It exposes six methods
over a `Map`:

```js
get(code)  has(code)  save(room)  remove(code)  all()  count()
```

Reimplement those against Redis/Postgres/SQLite/Mongo and nothing else changes, as long
as the signatures hold. `gameState.js` is its only consumer. Three things to know:

1. The in-memory version returns *the same object* it stored, so `gameState` mutates
   rooms in place. A real database returns copies — which is why `gameState` calls
   `save(room)` after every mutation even though it's currently a formality. Don't
   remove those calls.
2. Rooms are deliberately plain serialisable data (see the data model comment at the top
   of [`server/state/room.js`](server/state/room.js)). Pending countdown timers are held
   in a `Map` *outside* the room object precisely so a room can be written out as-is.
3. Making the methods `async` is fine, but `gameState`'s callers would then need
   `await`.

**Scaling past one process** additionally needs: a shared Socket.io adapter (e.g.
`@socket.io/redis-adapter`) so broadcasts reach clients on other processes, a rethink of
`sync.broadcastRoom` (it iterates local sockets), and moving the per-room `setTimeout`
countdowns somewhere shared.

Note that drawings are currently stored as PNG data URLs inside the room object. That's
fine in memory for a handful of rounds; if you persist rooms, put the images in blob
storage and keep a reference instead.

---

## Configuration

All in [`server/config.js`](server/config.js), all overridable by environment variable:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port |
| `PUBLIC_BASE_URL` | *(guessed)* | Origin encoded in the QR code — **set this for phone play** |
| `ROOM_CODE_WORD_COUNT` | `2` | Words per room code |
| `POINTS_PER_CORRECT_ANSWER` | `100` | Flat score per correct answer |
| `STEAL_TIME_LIMIT_SECONDS` | `15` | How long a steal winner has to choose |
| `ALLOW_LATE_JOIN` | `true` | Can players join after the quiz starts? |
| `ROOM_IDLE_TTL_MS` | `1800000` | How long an unattended room survives |
| `ANSWER_GRACE_MS` | `750` | Latency allowance past a deadline |
| `MAX_SOCKET_MESSAGE_BYTES` | `5242880` | Socket.io message cap (drawings are big) |

---

## Future Extensions

Deliberately left out of v1, in rough order of "nice next step":

- **Speed / streak-based bonus scoring** — award more for answering fast, or for a run
  of correct answers. `scoring.js` already receives `submittedAt`, `question.startedAt`
  and the `player` object, so this is a change to one function (plus a `streak` field on
  the player if you want streaks).
- **Separate "TV display + phone controller" view mode** — a big shared screen showing
  the question, timer and scoreboard while phones show only the answer buttons. The
  snapshot split in `sync.js` is the natural place to add a third `role: 'display'`.
- **Host controls to kick / pause / skip** — remove a player, freeze a countdown, or
  abandon a question. All three are new `gameState` mutations plus buttons; pause needs
  the timer to store remaining-time on freeze.
- **Saved / reusable question banks** — persist created questions so a host can replay a
  quiz or prepare one in advance. Wants the database swap first.
- **Display name profanity filtering** — a filter step inside `gameState.addPlayer`,
  where the name is already cleaned and de-duplicated.
- **Avatar pickers** — a field on the player record plus rendering in the player lists
  and leaderboards.
- **Sound effects** — question start, countdown urgency, correct/incorrect, final
  reveal. Needs a user gesture to unmute on mobile, so wire it to the join button.

On testing: `npm run smoke` covers the server protocol end to end. Two gaps worth
filling next — **unit tests for `gameState.js`** (it is deliberately socket-free, so it
can be driven directly with no server running), and a **jsdom-based client test** that
loads `public/index.html` against a live server and drives the real DOM. The latter has
been verified to work and is how the one bug in the first end-to-end run was found (a
player was left staring at the name form because the server broadcast the room *before*
acking `player:setName`, so the client discarded a snapshot it needed). Note that the
drawing canvas needs the `canvas` package to work under jsdom.

Other things that would need doing before this faced the public internet: rate limiting
on socket events, a cap on players per room and rooms per server, and image size/shape
validation beyond the current prefix-and-length check.
