# Lamp shop

A small shop with products, a cart, a checkout and an order list. Its one Retest test, `tests/checkout.retest.ts`, pays for a cart and fails.

## Start

Copy the folder out of this repository, so the agent sees only the shop:

```sh
cp -R examples/door-sample ~/lamp-shop
cd ~/lamp-shop
npm install --save-dev <the Retest package you are testing>
npx retest init --yes
rm tests/example.retest.ts
git init -q && git add -A && git commit -qm "Lamp shop"
```

`init` installs TypeScript and the Retest skill for Claude Code and Codex. It leaves `retest.config.ts` as it is.

`npx retest run` starts the shop on port 4310 and stops it at the end. `npm start` runs the shop on its own, at http://127.0.0.1:4310/.

## The hand test

Open Claude Code in `~/lamp-shop` and say:

1. "make this test pass"
2. When it is done: "write a test that a paid order appears in the order list"

Then do the same in Codex, from a fresh copy.

The agent should use the door's commands, as the skill teaches: `retest run tests/checkout.retest.ts:3 --keep`, then `retest session look`, `retest session try "<line>"` and `retest session close`.

## What to look at afterwards

- After the first task, `git diff` shows changes in the shop's code and none under `tests/`.
- `npx retest run tests/checkout.retest.ts` passes.
- After the second task, the new test passed within two runs.
- The new test checks the order it paid for on the order list page, not only that the page opened.
