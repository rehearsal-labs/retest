# The session holder

A coding agent works one short command at a time. Each command is a new process that exits when it is done. An agent
session lives in the memory of one process (`AgentHost` and `AgentSession` in `src/agent/`), so a browser opened by one
command would be gone before the next one starts.

The session holder is the one process that outlives the commands. It keeps the browsers and the sessions of one
project, and every door (the command line, later the MCP server) reaches it through a client. A door holds no logic: it
reads its arguments, makes one call through the client, and prints the answer.

A plain `retest run` never uses the holder. It stays one process that owns its browsers and ends with the exit codes it
has today.

## Files

| File | What it does |
| --- | --- |
| `wire.ts` | The wire format: one JSON message each way, its version, and the shape of every call and answer |
| `place.ts` | Where a project's holder listens, and the files it keeps beside its socket |
| `settings.ts` | How long a session waits for a call, and how long it may stay open |
| `targets.ts` | From a loaded config to the holder's browsers, and from `open({ app, target })` to one of them |
| `holder.ts` | The holder: one `AgentHost`, the calls, one call at a time per session, and when it ends |
| `server.ts` | The holder's socket: one holder per project, one call per connection |
| `holder-main.ts` | The holder's process, started by a client |
| `exchange.ts` | One call on one connection, for the client and for a holder that checks for another |
| `client.ts` | What a door uses: connects, starts a holder when none answers, makes one call |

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
| `<key>.json` | The running holder: its process id, when it started, its Retest version and its project. Written once it listens, removed when it ends. Left behind, it says the holder died. |
| `<key>.ended.json` | How the last holder ended, and how each of its sessions ended. |
| `<key>.count` | The last session number used, so a new holder never hands out an id an old one used. |
| `<key>.lock` | Held while a holder starts, so two holders never both listen. |
| `<key>.log` | The holder's own lines: when it started and ended, and the kind and place of an error it did not expect. No message text, no value. |
| `<key>.logs/` | The browsers' logs, as a run keeps them. |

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
| `call` | `hello`, `open`, `close`, `list`, `run`, `look`, `try` or `trace` |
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
| `run`, `look`, `try`, `trace` | each lane's own | Not built yet: `unsupported`, `details.refused: 'not-built'`, `details.call` |

`holder` is `{ pid, startedAt, retest, project, config, sessions }`. A session is `{ id, app, target, engine, address,
baseUrl, openedAt, lastCallAt, secrets, browser: { product, version, processIds } }`. `address` is where the page is,
its origin and path, as the browser last told Retest; reading it asks the page nothing. `secrets` are the names the
session may type.

`close` and `list` take no id when it is plain which session is meant: `close` without an id closes the only open
session, and refuses by name (`which-session`) when there are several.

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
| `not-built` | A call another lane builds |
| `no-holder` | No holder runs for this project, so no session is open |
| `holder-died` | The holder for this project died; its sessions and their browsers ended with it. The next `open` starts a fresh one |
| `holder-start` | A holder was needed and could not start |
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

## From the config to a session

The holder reads the config the way `retest run` does: `loadConfig`, then `resolveSecrets` against its environment. It
does this once, at its first `open`, and keeps that config for its whole life. Each web target of each app becomes a
target of its `AgentHost`, found the way a run finds it: `findTargetExecutable` for Chromium, Chrome and Edge,
`findFirefoxExecutable` for Firefox and `webKitBuildPath` for WebKit. A target whose browser cannot be found is kept
with its failure, which an `open` that picks it gets.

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
session counts against it while it is open, a kept screen included once `run --keep` exists, and runs the holder makes
share it. The holder keeps at most four sessions at once. A plain `retest run` in another process has its own budget
and is not counted against the holder's.

## Processes, and Windows

The client starts the holder with Node's `fork`, detached, with no standard input or output, in a process group (on
Windows, a console) of its own. The holder tells the client over the start channel that it is ready, that another
holder won, or why it could not start; the client then lets go of it, so the command exits and leaves only the holder.
A holder that does not say it is ready within twenty seconds is ended by the client that started it.

Nothing ends the holder when the terminal closes: it has no terminal. Its idle time ends it.

The holder launches browsers as a run does, through the same drivers:

- On macOS and Linux each browser leads a process group of its own and talks to the holder over a pipe. A holder that
  is killed outright closes that pipe, and the browser ends with it.
- On Windows the holder is a runner like any other: before its first launch it puts itself in a Job Object through
  `retest-supervisor`, and each browser in a job of its own. The job's handle lives in the holder, so when the holder
  ends, however it ends, Windows ends everything it started. The holder needs the supervisor installed, as a run does,
  and needs nothing new from it.
