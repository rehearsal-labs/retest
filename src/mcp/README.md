# The MCP server

`retest mcp` is the session commands as a Model Context Protocol server, for a coding agent's MCP client. It speaks
the protocol itself, over standard input and output, with no library: `playwright` stays the only package Retest
depends on. The server holds no logic. Each session tool reads its arguments into one call through the session client
(`src/session/client.ts`), and answers with the text `retest session` prints for the same call
(`src/session/answer-text.ts`). `verify` and `score` read theirs into their command's command line, which the server
runs itself.

## Files

| File | What it does |
| --- | --- |
| `messages.ts` | JSON-RPC as MCP uses it: one message per line, the error codes, the protocol versions it speaks |
| `tools.ts` | The seven tools, their input schemas, and the call or command line each one's arguments make |
| `guide.ts` | The skill's files as the server's instructions and resources |
| `server.ts` | The server: both eras of the protocol, the tools, the resources, cancellation |
| `../cli/commands/mcp.ts` | The command: standard input to the server, the server's lines to standard output, and verify and score run in its process |

## The protocol

Two eras, as the 2026-07-28 revision lets one server serve both:

| Era | Revisions | How a client starts |
| --- | --- | --- |
| Modern | 2026-07-28 | No handshake. Every request names `io.modelcontextprotocol/protocolVersion` and `io.modelcontextprotocol/clientCapabilities` in `params._meta`. `server/discover` gives the versions, the capabilities and the instructions. |
| Legacy | 2025-11-25, 2025-06-18, 2024-11-05 | `initialize`, then `notifications/initialized`. The answer is the client's revision when the server speaks it, and 2025-11-25 otherwise. The process keeps that revision for its life. |

2025-03-26 is not spoken: it is the one revision that asks a server to take a batch of messages. A client that asks
for it is offered 2025-11-25.

What the server answers:

| Method | Answer |
| --- | --- |
| `initialize` | The agreed revision, `capabilities: { tools: {}, resources: {} }`, `serverInfo: { name: 'retest', version }`, and the skill's main text as `instructions`. A second `initialize` is refused. |
| `server/discover` | 2026-07-28 only: `supportedVersions: ['2026-07-28']`, the same capabilities and instructions |
| `ping` | `{}`, in the legacy era, before `initialize` too. 2026-07-28 has no ping. |
| `tools/list` | The seven tools, in one page |
| `tools/call` | One session call, or `verify` or `score` run by the server; the answer as text, with `isError: true` when the call failed |
| `resources/list` | The guide and each topic, in one page |
| `resources/templates/list` | None |
| `resources/read` | The text of one resource |
| `notifications/cancelled` | The request it names is stopped in the session holder and left unanswered |

In 2026-07-28 every result carries `resultType: 'complete'` and the server's name in `_meta`, and the lists, the
discovery and a read carry `ttlMs: 0` and `cacheScope: 'public'`.

Errors: a line that is not JSON is `-32700` with no id; a batch, a null id or a message that is not JSON-RPC is
`-32600`; a method the server does not have is `-32601`; bad params, an unknown tool, a cursor or a request before
`initialize` that names no version is `-32602`; a resource that is not there is `-32002` in the legacy era and
`-32602` in 2026-07-28; a version it does not speak is `-32022`, with the versions it does; a guide that cannot be read
is `-32603`. A tool's own failure is never a protocol error: it is the tool's text, with `isError`.

Nothing but messages goes to standard output, one per line. The server's own lines go to standard error: that it
started, a line it could not read, and a failure of its own. Never a message's content.

## The tools

| Tool | Arguments | Call |
| --- | --- | --- |
| `run` | `file`, `line?`, `keep?: 'on-failure'` | `run`, as `retest run <file>[:line] --keep` makes it |
| `open` | `app?`, `target?` | `open` |
| `look` | `session?`, `in?` | `look` |
| `try` | `session?`, `line` | `try` |
| `close` | `session?` | `close` |
| `verify` | `files?`, `playwright?`, `mutations?` | none: `retest verify --json`, run by the server |
| `score` | `url` | none: `retest score <url> --json`, run by the server |

Arguments that do not fit the tool's schema make no call: the tool answers what is wrong, with `isError`. Every tool's
call is built; its words are in `answer-text.ts`, and `retest session` prints them too. A refusal is `isError`. A line
`try` ran that failed is not: the call went through, and its text says the line failed, as `retest session try` exits 1
for it.

`verify` and `score` make no session call. The server runs their commands in its own process, with `--json` and the
`--config` it was given when the command reads one, and answers what the command prints: the JSON, then any line it
wrote to standard error, such as the run's own failure. A command line the command refuses is its sentence, with
`isError`. Call `verify` after writing or editing a test, once `run` says it passed, and `score` on a page before
writing its tests.

A next step is named as the call it is, such as `next: look s1`, never as a terminal command or a tool, so the same text
reads right in both. The skill says once how a call maps to each.

## The config, and the secrets

Each call names the config file the way `retest session` does: `--config`, or `retest.config.ts` in the folder the
server was started in, checked before every session call with the same sentence the command line gives when it is
missing. `verify` follows `retest verify`'s own rule for the config, and `score` reads none, so it works without one.
Both keep secrets out as their commands do.

The server keeps one session client for its life. When its first `open` starts the session holder, the holder runs
with the server's environment, and the client keeps the holder's start mark, so every session the server opens types
the config's secrets from the environment its MCP client gave it. When a holder that another process started is
already running, the server's sessions type no secret, as `src/session/README.md` says.

## Cancellation

A cancelled request is never answered, and its call is stopped. Each tool's call carries a signal of its own; the
cancel aborts it, the session client closes the call's connection, and the holder stops what it ran for it: a `try`'s
line is stopped as a test is, a `look` gives up its read, and a `run` stops as an interrupt stops `retest run`, with its
result written and nothing kept. The session then takes its next call. A cancelled `verify` or `score` stops as an
interrupt stops its command, and the server waits for it to stop before it ends.

When standard input ends, or the command is interrupted, the server stops every call and answers nothing more. Then it
closes the sessions its own calls opened, an `open`'s session and the screen a `run` kept, that are still open, within
15 seconds in all, and exits. A client that starts the server again is not held back by the sessions of the one before,
and the next `open` starts a holder with the new server's environment. A session another client opened is left alone.
