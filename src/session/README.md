# The session holder

A coding agent works one short command at a time. Each command is a new process that exits when it is done. An agent
session lives in the memory of one process (`AgentHost` and `AgentSession` in `src/agent/`), so a browser opened by one
command would be gone before the next one starts.

The session holder is the one process that outlives the commands. It keeps the browsers and the sessions of one
project, and every door (the command line, later the MCP server) reaches it through a client. A door holds no logic: it
reads its arguments, makes one call through the client, and prints the answer.

A plain `retest run` never uses the holder. It stays one process that owns its browsers and ends with the exit codes it
has today. `retest run <file>[:line] --keep` does: the holder runs the test, and keeps the screen of a test that fails
as a session. See "A run that keeps its screen" below.

## Files

| File | What it does |
| --- | --- |
| `wire.ts` | The wire format: one JSON message each way, its version, and the shape of every call and answer |
| `place.ts` | Where a project's holder listens, and the files it keeps beside its socket |
| `settings.ts` | How long a session waits for a call, and how long it may stay open |
| `targets.ts` | From a loaded config to the holder's browsers, and from `open({ app, target })` to one of them |
| `holder.ts` | The holder: one `AgentHost`, the calls, one call at a time per session, the screens runs kept, and when it ends |
| `look.ts` | The look: the page's address and title, its tree, and what came since the last look |
| `try-line.ts` | The try: one line of test code on a session's page through the runner's `runLine`, and the line to keep |
| `screen-watch.ts` | What a session's page did between two looks: dialogs, console errors and failed requests |
| `answer-text.ts` | The words both doors print for every call's answer |
| `run-call.ts` | The run call: from its arguments to the run `retest run` makes, the runner, and the trace of a run folder |
| `server.ts` | The holder's socket: one holder per project, one call per connection |
| `holder-main.ts` | The holder's process, started by a client |
| `exchange.ts` | One call on one connection, for the client and for a holder that checks for another |
| `client.ts` | What a door uses: connects, starts a holder when none answers, gives a run a holder of its own, makes one call |

## One holder per project

A project is the folder its config file is in. The holder is named after a hash of that folder's real path (lower
case on Windows), so every command run against the same config reaches the same holder.

| System | Where it listens |
| --- | --- |
| macOS, Linux | A socket `<key>.sock` in `retest-<uid>` under the system's temporary folder. A socket's path holds at most about 100 bytes on macOS, so when that path would be longer, the folder is `/tmp/retest-<uid>`. |
| Windows | A named pipe, `\\.\pipe\retest-session-<user>-<key>`, where `<user>` is a hash of the user's name and domain. Its files live in `retest-sessions` under the user's temporary folder. |

Only the same user reaches it:

- On macOS and Linux the folder is made with mode `0700`. Before using it, the holder and the client check that it is
  a folder, not a link, owned by this user, with no access for anyone else. A folder that fails the check is refused by
  name, and no holder runs there.
- On Windows a named pipe's default access list lets only its creator, the administrators and the system write to it.
  Another user can open it only to read, and a holder answers nothing until it has read a call.

Beside the socket the holder keeps:

| File | What it holds |
| --- | --- |
| `<key>.json` | The running holder: its process id, when it started, its Retest version and its project. Written once it listens, marked with `endingAt` as it begins to end, removed when it ends. An ending holder renews the mark every 5 seconds until it has ended, and a client takes a mark as fresh for 15. A client waits for a holder while its fresh mark says it is ending, or while something still takes a connection at the project's address, never for a process id alone, which another process may have now. Left behind with no mark, and with nothing listening, it says the holder died. |
| `<key>.ended.json` | How the last holder ended, and how each of its sessions ended. |
| `<key>.count` | The last session number used, so a new holder never hands out an id an old one used. |
| `<key>.lock` | Held while a holder starts, so two holders never both listen. |
| `<key>.log` | The holder's own lines: when it started and ended, and the kind and place of an error it did not expect. No message text, no value. |
| `<key>.logs/<pid>/` | One holder's own logs, its app servers' and its browsers', written through the holder's redactor, which every session's redactor teaches, so they hold no value the holder knew as it wrote. Removed when that holder ends. A holder that opened nothing keeps them, written again with every value it knew by then, since the failure of its open may name its server's log. A holder that starts removes the folder of every holder that no longer runs, and any file loose in `<key>.logs/`. |

A second holder for the same project never starts. A starting holder takes the lock, asks the socket's holder who it
is, and when one answers it gives up and tells the client that started it to use that one. Only when nothing answers
does it remove a socket left behind and listen. Two holders that start together queue on the lock.

## The wire format

One call is one connection. The client connects, writes one line, reads one line, and both sides close. A line is one
JSON document and a newline, at most 4 MiB. Nothing else travels on the connection.

A call:

```json
{ "wire": "retest-session", "version": 1, "id": "c-6f0d…", "retest": "0.6.0", "config": "/work/shop/retest.config.ts", "starter": "8c1e…", "call": "open", "args": { "app": "web" } }
```

| Field | What it is |
| --- | --- |
| `wire` | Always `retest-session`, so nothing else listening on a socket is taken for a holder |
| `version` | The wire's version, `1`. A holder answers another version with a refusal that names both |
| `id` | Any text up to 100 characters; the answer carries it back |
| `retest` | The Retest version of the caller. A holder of another version answers only `hello`, `list` and `close` |
| `config` | The absolute, real path of the config file the caller uses. Every call names it |
| `starter` | Present only on calls from the process that started this holder; see "Where secrets come from" |
| `call` | `hello`, `open`, `close`, `list`, `run`, `end`, `look` or `try` |
| `args` | The call's arguments, an object |

An answer:

```json
{ "wire": "retest-session", "version": 1, "id": "c-6f0d…", "ok": true, "answer": { … } }
{ "wire": "retest-session", "version": 1, "id": "c-6f0d…", "ok": false, "failure": { "class": "usage", "message": "There is no session s7. Open now: s1.", "details": { "refused": "unknown-session", "session": "s7" } } }
```

A failure is Retest's own `Failure`, with its usual classes. `details.refused` names what went wrong, so a door can act
on it without reading the sentence. A rule's id, when a rule refused, travels in `details.rule`, as everywhere.

### The calls

| Call | Arguments | Answer |
| --- | --- | --- |
| `hello` | none | `{ holder }`: who answers |
| `open` | `app?`, `target?` | `{ session, withheld, holder }`: the session, the secrets it may not type, the holder |
| `close` | `session?` | `{ session: { id, ending }, problem?, holderEnding }` |
| `list` | none | `{ sessions, holder }` |
| `run` | `file`, `line?`, `row?`, `targets?`, `keep?: 'on-failure'` | `{ runFolder, exitCode, report, trace, screen, session, holder }` |
| `end` | none | `{ pid, sessions }`: the holder that ended, and how each session it ever held ended |
| `look` | `session?`, `in?`, `trace?` | `{ session, app, kept?, address, title, within?, tree, dialogs, console, network, since }`; see "Look and try". With `trace`, on a kept screen: `{ runFolder, exitCode, trace, screen, failure? }` |
| `try` | `session?`, `line` | `{ session, status, steps, failure?, keep?, notKept?, printed?, durationMs }`; see "Look and try" |

`holder` is `{ pid, startedAt, retest, project, config, sessions }`. A session is `{ id, app, target, engine, address,
baseUrl, openedAt, lastCallAt, secrets, browser: { product, version, processIds }, kept? }`. `address` is where the
page is, its origin and path, as the browser last told Retest; reading it asks the page nothing. `secrets` are the
names the session may type. `kept` is there for a screen a run kept: `{ runFolder, file, line }`, the run and the
failing line.

`run`'s `trace` is the short trace of the run's first test that did not pass, as data (`ShortTrace` in
`src/reporters/trace.ts`), or null when every test passed; `screen` is `{ kind: 'kept', session }` or
`{ kind: 'not-kept', reason }`; `report` is the run's report as `retest run --reporter agent` prints it; `exitCode` is
the run's own. A run whose test failed is still an answer, not a failure: the call did what it was asked.

`close`, `look` and `try` take no id when it is plain which session is meant: without one they reach the only open
session, and refuse by name (`which-session`) when there are several.

The client adds one field of its own when it found no holder: `lastHolder`, what became of the one before.
`{ kind: 'died', pid, startedAt }` when a holder left its record behind, or `{ kind: 'ended', endedAt, why, sessions }`
when one ended on its own. With no holder, `list` answers `{ sessions: [], holder: null }`.

### Refusals by name

| `details.refused` | When |
| --- | --- |
| `bad-request` | The line is not a call of this wire |
| `wire-version` | The call speaks another version of the wire |
| `retest-version` | The holder runs another Retest version; close its sessions and the next `open` starts a holder of this one |
| `unknown-call` | No such call |
| `bad-part` | `look`'s `in` names no part of the page as a look writes one |
| `not-starter` | A run sent to a holder its command did not start; see "A run that keeps its screen" |
| `holder-taken` | Another command started a holder as a run started its own, so the run did not start |
| `bad-run` | The run's file, line or target is not one the project has |
| `no-run` | A look's `trace` names a folder that is not a run folder |
| `no-holder` | No holder runs for this project, so no session is open |
| `holder-died` | The holder for this project died; its sessions and their browsers ended with it. The next `open` starts a fresh one |
| `holder-start` | A holder was needed and could not start |
| `holder-busy` | The project's holder still holds it, ending or answering nothing, so no second holder starts beside it; the refusal says how to stop it |
| `holder-ending` | The holder is ending. The client starts a new one for `open`; other calls get this answer |
| `other-config` | The holder serves another config file of the same folder |
| `config-changed` | The config file changed since the holder read it, as it opened the sessions it holds. Close them, and the next `open` reads it again |
| `no-session`, `which-session` | No session is open, or several are and the call named none |
| `unknown-session` | No session of that id was ever opened by this holder |
| `session-ended` | That session ended, and `details.ended` says how: `ended`, `lost` (its browser was lost), `caller_silent`, `held_too_long` or `stopped` |
| `concurrent` | Class `concurrent_commands`: the session is still running another call |
| `too-many-sessions` | The holder already keeps as many sessions as it may |
| `which-app`, `unknown-app`, `unknown-target`, `not-a-browser`, `no-web-target` | `open` cannot tell which browser to open |
| `emulation`, `proxy` | The target emulates a screen or goes through a proxy, which a session opened through the holder cannot do yet |

## A run that keeps its screen

`retest run <file>[:line] --keep` and the MCP server's `run` tool make one `run` call. A run always gets a holder of its
own (decision D35 of the round), so it types the secrets of the command that asked for it:

1. The client sends `end` to the project's holder, when one answers. That holder stops a run it was running, closes
   every session and kept screen and every browser it launched, answers with how each of its sessions ended, and
   exits. The client waits until it has left its place (its record is gone), at most `endWithinMs`. A holder of
   another Retest version answers `end` too. A holder that is already ending, as one does when its last session
   closes, has stopped listening, so `end` finds nothing there or has its connection cut; the client waits for it to
   leave its place the same way, so the new holder never starts beside it.
2. The client starts a new holder with its own environment and start mark, and sends `run` with the mark. A holder
   refuses a run without its start mark (`not-starter`), since the run would type the secrets of another command's
   environment.
3. The holder runs the test through `runFiles`, as `retest run <file>[:line]` in the project's folder would: the file
   checked as the command line checks it, the config the holder read, the secrets of its environment, the config's
   budgets, a run folder `.retest/runs/<time>`, every rule a run has, and the agent report. With `keep: 'on-failure'`
   it keeps the page of a test that fails (`src/runner/held-page.ts`); the result is written before the page is handed
   over, so nothing a session does changes a verdict.
4. The holder reads the short trace from the run's result and events, and the run folder's diagnostics files.

When the test failed, the held page becomes a kept screen: a session with an id from the holder's numbers, counted
against the session limit (four) and the holder's session budget, which the run drew its session from. `list` shows
it with its app and address, and `close` releases it (`HeldPage.release()`: its context, its browser, the app server
the run started for it, then its sessions given back). It ends like any session after thirty minutes with no call
naming it, after two hours whatever happens, and when its browser is lost. When the test passed, nothing is kept and
the holder ends once the run's answer has gone. A second `run --keep` ends the holder that kept the first screen, so
the fix loop never waits on its own last screen. A run's answer names the sessions the holder before it closed.

The caller's connection stays open for the whole run. A caller that goes away, as when `retest run --keep` is
interrupted, stops the run as an interrupt stops `retest run`: its result is written, and nothing is kept.

One run at a time: a second `run` while one runs is refused with `concurrent_commands`.

### What a kept screen holds

A kept screen is a `KeptScreen` in `holder.ts`: its `id`, `app`, `target`, `engine`, the browser's `processIds`,
`from` (the run folder and failing line), `openedAt`, `lastCallAt`, `running`, `watch`, `looked`, and `page`, the
runner's own `HeldPage`. `runLine(screen.page, line)` runs a try's line on it, with the test's budgets, secrets and
inboxes, which travel inside the held page; `screen.page.page` is the live `OwnedPage` a look reads,
`screen.page.redactor` hides what the run learned and what a line typed since, and `screen.page.routes` are the made-up
responses still on the page.

## Look and try

`look` and `try` reach an opened session and a kept screen alike, one call at a time: a second call to a session while
one runs gets `concurrent_commands`, and nothing reaches the page. Each renews the session's idle time. A caller whose
connection closes, as a cancelled MCP request does, stops its call.

`look({ session, in? })` reads the screen once and sends no input (`look.ts`):

- The address, cut to its origin and path with no query (`?…` stands for one), and the title.
- The tree: Playwright's accessibility snapshot of the page, or of the one part `in` names, kept
  to what a person can act on and what announces itself, at most sixty lines and a count of the rest
  (`src/driver/playwright/tree.ts`). A password field's value is never in it: the driver reads which fields are
  password fields, now or at any earlier look, in Playwright's utility world, where the page's scripts cannot fake an
  input's type, and writes `value withheld` for each, whatever it holds. A page whose driver reads no tree, as a stand-in browser of Retest's own tests, gets a
  `not-read` tree with the reason.
- `in` names a part as a line of the look writes it, a role and its name in quotes, such as `region "Cookies"`, or as
  the short trace writes a locator: `testId "notice"`, `label "Email"`, `text "Saved"`, `placeholder "…"`,
  `css "form"`. It matches whole (R9). A part that matches nothing or several elements is the call's failure.
- The JavaScript dialogs Retest answered, and the page's console errors and failed requests, since the last look, or
  since the session opened or was kept (`since`). The holder starts a watch on each session's page as it opens or is
  kept (`screen-watch.ts`), through the driver's own `onUnwaitedDialog` and `collectDiagnostics`; a driver that
  collects none says so.
- Every text is redacted with every value the holder knows as a secret: the starter's `env` values, and each value a
  function source or an inbox gave a line of any of its opened sessions. A kept screen's text is redacted with its run's
  values first.

`try({ session, line })` runs one line of test code on the screen through the runner's `runLine` (`try-line.ts`), so
every rule is a test's: the runner judges each look, a secret is typed by name only, and no click is forced. The line
sees the session's page as `page` and under its app's name, with `expect`, `secret` and `inbox`, and no variable of an
earlier line; "made no check" is never raised. On an opened session the line runs with the config's budgets, its
inboxes from the session's opening, and the holder's environment for its process. Its secrets are the starter's; a
session another command opened has every secret withheld, and a fill of one fails with why. The answer gives each
action and check, the failure as a test would get it (with `details.rule` when a rule refused), what the line printed,
and `keep`, the line as written, only when it passed. A passing line that holds a secret's value is never given back
(`notKept`).

## A look's trace

`look({ session, trace: true })` on a kept screen gives the short trace of the run that kept it again, from its run
folder: `retest inspect`'s reader, then the same trace, for a caller whose run answer never came. It asks the page
nothing. An opened session has no run, and refuses it with `no-trace`.

## The agent session the door does not call

The holder opens each session through `AgentHost.open`, and reaches its page through `session.page`: a look reads it
(`look.ts`), and a try runs a line on it through the runner's `runLine` (`try-line.ts`), as a test's own line runs. The
door never calls an `AgentSession`'s `act`, `observe`, `recipe`, `check`, `saveState` or `frame`: those are the agent
host's API for other callers, such as Rehearsal. The host holds no secret of the holder's: a line types a secret
through the runner, with the session's redactor.

## From the config to a session

The holder reads the config the way `retest run` does: `loadConfig`, then `resolveSecrets` against its environment. It
does this once, at its first `open` or `run`, and keeps that config for its whole life. Each web target of each app becomes a
target of its `AgentHost`, found the way a run's pool finds it (`findWebTarget` in `targets.ts`): Chrome and Edge by
Playwright's channel, which Playwright finds where it installs; any other target the program its config names, or
Playwright's own build of its engine. A target whose browser cannot be found is kept with its failure, which an `open`
that picks it gets.

`open({ app, target })` takes `app`, or the config's default app. It takes `target`, or the app's first browser
target in the config's order. An Electron or native target is refused by name (`not-a-browser`). The session opens on a
blank page; the app's base URL is in the answer, and relative addresses resolve against it. The holder never starts the
app's server.

The config file is read again, as bytes, at each `open`. When it changed, the `open` is refused with `config-changed`:
the holder's browsers and secrets came from the old one. A file the config imports is not checked. `close` and `list`
always work.

## Where secrets come from

The rule: each call names the config, the holder reads a secret's source from the environment of the call that opened
the session, and no value ever travels over the socket.

What the code allows:

- A process can read only its own environment. Nothing on the socket can carry another process's environment without
  carrying its values.
- So the holder reads secrets from its own environment. A client that starts a holder gives it its own environment, as
  any program it starts gets it. That is the only way an environment reaches the holder, and it is not the socket.
- The client that starts the holder also gives it a random start mark, in the variable `RETEST_SESSION_START`. The
  holder takes the mark out of its environment at once, so no browser and no config sees it. The process that started
  the holder sends the mark with each of its calls, as `starter`.

So:

- A session opened by the call that started the holder types the secrets of that call's environment, exactly as
  `retest run` in the same terminal would. `env` sources are read once, when the holder reads its config. A function
  source runs in the holder each time a value is needed, as in a run.
- A session opened by any other call types no secret. Its environment could hold other values, or none, and the holder
  cannot tell without them. The `open` answer names the secrets it withheld (`withheld`), and a `fill` of one is
  refused by name. To type secrets, close every session of the project; the holder ends with its last session, and the
  next `open` starts a holder from that call's environment.
- A long-lived door, such as the MCP server, starts the holder once and keeps its mark, so all its sessions type
  secrets from its environment.
- A secret's value is never in a call, an answer, a holder file or the holder's log. The holder's browsers never see
  the variables the config's secrets and judges read.

This is the brief's rule, kept exactly, with one gap that cannot be closed without sending a value: a second terminal's
session never gets its own environment's secrets while a holder another terminal started is running. See the report of
this lane.

## Time

A session opened through the holder ends after thirty minutes with no call and after two hours whatever happens. Both
are settings, read from the environment of the call that starts the holder, in milliseconds:

| Variable | Default | What it bounds |
| --- | --- | --- |
| `RETEST_SESSION_IDLE_MS` | 1800000, thirty minutes | How long a session waits for a call. The holder itself ends after the same time with no call |
| `RETEST_SESSION_HOLD_MS` | 7200000, two hours | How long a session may stay open |

They are the holder's own `AgentHost` timeouts (`lease` and `hold`). The library's defaults for other callers, a
one-minute lease and a ten-minute hold, do not change. A holder already running keeps the settings it started with.

`list` and `hello` renew no session: only a call to a session counts as using it.

The holder ends when its last session ends, however it ended, when nothing has called it for its idle time, and ten
seconds after it started if no session was opened. It ends on `SIGTERM` and `SIGINT` too, closing every session first.
When it ends it closes every browser it launched.

## One call at a time

A session runs one call at a time. A second call to the same session while one runs gets `concurrent_commands`, as a
test's second command does, and nothing reaches the page. `close` is the exception: it stops what runs, as a test's
stop does, then closes the session.

## The session budget

The holder's sessions draw on one `SessionBudget` of its own, the same kind `runFiles` takes in `sessions`. A held
session counts against it while it is open, a kept screen included, and the runs the holder makes share it. The holder keeps at most four sessions at once. A plain `retest run` in another process has its own budget
and is not counted against the holder's.

## Processes, and Windows

The client starts the holder with Node's `fork`, detached, with no standard input or output, in a process group (on
Windows, a console) of its own. The holder tells the client over the start channel that it is ready, that another
holder won, or why it could not start; the client then lets go of it, so the command exits and leaves only the holder.
A holder that does not say it is ready within twenty seconds is ended by the client that started it.

Nothing ends the holder when the terminal closes: it has no terminal. Its idle time ends it.

A holder stops listening as soon as it begins to end, then closes its browsers, writes how it ended and removes its
record. A call that finds nothing listening, or whose connection was cut, while the record names a holder that still
runs, waits for that holder to leave its place, at most ten seconds, before it says what became of it or starts a new
one; so a call right after the last session closed never reads an ending holder as one that died. A holder removes only
its own record.

The holder launches browsers as a run does, through the same driver:

- On macOS and Linux each browser leads a process group of its own and talks to the holder over a pipe. A holder that
  is killed outright closes that pipe, and the browser ends with it.
- On Windows the holder is a runner like any other: before its first launch it puts itself in a Job Object through
  `retest-supervisor`, and each browser in a job of its own. The job's handle lives in the holder, so when the holder
  ends, however it ends, Windows ends everything it started. The holder needs the supervisor installed, as a run does,
  and needs nothing new from it.
