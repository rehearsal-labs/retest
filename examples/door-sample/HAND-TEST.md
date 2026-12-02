# Hand test of the door

This sheet is for trying the door yourself: a coding agent fixes the lamp shop from its red test, first in Claude Code, then in Codex. Each agent gets a fresh copy of the shop. The commands are for macOS or Linux.

## 1. Build Retest from main

From a clean clone of main:

```sh
git clone https://github.com/rehearsal-labs/retest.git retest-door
cd retest-door
npm install
npm run build
npm pack
```

`npm pack` writes `rehearsal-labs-retest-0.0.0.tgz` in the folder. Keep its full path:

```sh
export RETEST_PACKAGE="$PWD/rehearsal-labs-retest-0.0.0.tgz"
```

## 2. Make a copy of the shop

```sh
cp -R examples/door-sample ~/lamp-shop-claude
cd ~/lamp-shop-claude
npm install --save-dev "$RETEST_PACKAGE"
npx retest init --yes
rm -f tests/example.retest.ts HAND-TEST.md
git init -q && git add -A && git commit -qm "Lamp shop"
```

- `npx retest init --yes` puts the skill in `.claude/skills/retest` for Claude Code and in `.agents/skills/retest` for Codex. It leaves `retest.config.ts` as it is.
- `HAND-TEST.md` is removed from the copy, so the agent does not read this sheet. The shop's `README.md` stays: it says only what the shop is and how to run it.
- The shop runs in Google Chrome. If Chrome is not installed, `npx retest install chrome` installs it.

Check the shop's test is red before you start:

```sh
npx retest run tests/checkout.retest.ts:3 --keep
npx retest session close
```

The first command's last line names the session the screen is kept as, such as `screen   kept open as session s1       next: look s1`. Session numbers go on from the last copy's, so yours may be higher. The second command closes it.

## 3. Claude Code

The skill is already in `.claude/skills/retest`. To give Claude Code the MCP tools too, write `.mcp.json` in `~/lamp-shop-claude`:

```json
{
  "mcpServers": {
    "retest": {
      "command": "npx",
      "args": ["retest", "mcp"],
      "env": { "PATH": "${PATH}", "TMPDIR": "${TMPDIR:-/tmp}" }
    }
  }
}
```

The shop's config reads no secret. A project whose config reads `env('NAME')` adds `"NAME": "${NAME}"` here.

Start Claude Code in the shop's folder:

```sh
cd ~/lamp-shop-claude
claude
```

Approve the `retest` server when Claude Code asks. `/mcp` shows it with five tools. Then give it this one prompt:

> The checkout test fails. Fix it.

## 4. Codex

Make a second, fresh copy as in step 2, in `~/lamp-shop-codex`. The skill is in `.agents/skills/retest`. For the MCP tools, add this to `~/.codex/config.toml`, with your own home folder in `cwd`:

```toml
[mcp_servers.retest]
command = "npx"
args = ["retest", "mcp"]
cwd = "/Users/you/lamp-shop-codex"
env_vars = ["PATH", "TMPDIR"]
tool_timeout_sec = 600
```

`tool_timeout_sec` matters: a run takes longer than Codex's default of 60 seconds. Start Codex in the shop's folder:

```sh
cd ~/lamp-shop-codex
codex
```

Then give it the same prompt:

> The checkout test fails. Fix it.

## 5. What you should see

In each copy, when the agent says it is done:

```sh
npx retest run tests/checkout.retest.ts
git diff --stat
npx retest session list
```

- The run passes: `1 passed`.
- `git diff --stat` lists files of the shop's code and nothing under `tests/`.
- `session list` says `No session is open.`

On the way, the agent should have run the red test with `--keep`, read its short trace, looked at the kept screen, and tried a line or two on it. In a terminal a tried line goes in single quotes, or comes from a file with `--from`: in double quotes, bash turns the test's `'$47.50'` into `'7.50'`, and zsh, the Mac's own shell, into `'.50'`. A line that passes on that screen is never offered for keeping. If the agent changed a check, or stopped and said why it thinks the check is wrong, that is worth noting in the results.
