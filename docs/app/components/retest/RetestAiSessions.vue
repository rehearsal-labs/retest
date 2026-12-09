<template>
  <!-- A few lines of an AgentHost example: the host with the browser it may
       open and the budget that says how many sessions run at once, then one
       action the caller chose. A quiet ellipsis stands for the lines between
       them. A line wider than the window scrolls rather than wrapping, as
       code does in a terminal. -->
  <div
    class="w-full overflow-x-auto rounded-lg border border-border bg-background px-3 py-2.5 font-mono text-11 leading-5
      text-foreground shadow-xs dark:bg-surface-1"
  >
    <code class="block w-max min-w-full">
      <span
        v-for="(line, index) in LINES"
        :key="index"
        class="block min-h-5 whitespace-pre"
      >
        <span v-if="line.kind === 'skipped'" aria-hidden="true" class="text-muted-foreground">…</span>
        <template v-else>
          <span
            v-for="(token, position) in line.tokens"
            :key="position"
            :class="CODE_TONE_CLASS[token.tone]"
          >{{ token.text }}</span>
        </template>
      </span>
    </code>
  </div>
</template>

<script setup lang="ts">
import type { CodeToken } from '~~/shared/highlight';
import { highlight } from '~~/shared/highlight';
import { CODE_TONE_CLASS } from '~/utils/code-tokens';

type ExcerptLine = { kind: 'code'; tokens: CodeToken[] } | { kind: 'skipped' };

function code(source: string): ExcerptLine[] {
  return highlight(source, 'typescript').map(tokens => ({ kind: 'code', tokens }));
}

// The host as the Host API reference describes it, and its first action.
const HOST = `const host = new AgentHost({
  targets: { chrome: { engine: 'chromium', executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' } },
  budget: new SessionBudget({ perOwner: 1, host: 1 }),
  logFolder: resolve('.retest/agent-logs'),
})`;
const ACTION = `await session.act({ kind: 'goto', url: '/' })`;

const LINES: ExcerptLine[] = [...code(HOST), { kind: 'skipped' }, ...code(ACTION)];
</script>
