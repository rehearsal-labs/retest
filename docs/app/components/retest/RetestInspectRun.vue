<template>
  <RetestTerminalLines :lines="lines" />
</template>

<script setup lang="ts">
import type { TerminalSegment } from './RetestTerminalLines.vue';
import { colourCardLine, colourRetest } from './RetestTerminalLines.vue';

// What `npx retest inspect <run-folder> --test "<test-id>"` printed with
// Retest 0.7.0 for the same failing run as the card: it read that run's folder
// (its events, its diagnostics file and its screenshot). One line is left out,
// the paragraph after the coverage lines on what Playwright does not report;
// the rest is unchanged. The test's timeline comes first, each step at its
// time since the test started, then what the page logged and requested, then
// the same failure card.
const INSPECTED = `  examples/task.retest.ts › saves a task  web=chrome  examples/task.retest.ts:3:1
  Failed · 5.3s · 1 check

       0 ms  started
     133 ms  web  diagnostics capture started
     171 ms  web  navigated to "Tasks" at http://127.0.0.1:64042/, by goto
     172 ms  web  goto → http://127.0.0.1:64042/  34 ms
     211 ms  web  fill getByTestId('task-title'), 17 characters  38 ms
     256 ms  web  click getByTestId('save-task')  44 ms
       5.3s  ✗ toHaveText getByTestId('saved-task')  5s  check_failed
               looked 14 times, failed on o13: 1 match, text "Release checklis"
       5.3s  web  diagnostics console empty · network 2 requests
                    file .retest/runs/2026-12-08T21-05-37.624Z/diagnostics/examples-task-retest-ts-sa-2i509v6rzrjac-pupjyt7d4j-web-1fszmh3anyupd.jsonl
       5.3s  screenshot .retest/runs/2026-12-08T21-05-37.624Z/artifacts/examples-task-retest-ts-sa-2i509v6rzrjac-pupjyt7d4j-web-1fszmh3anyupd-failure.png  chromium, session pupjyt7d4j:web
       5.3s  failed  5.3s

  Diagnostics web  console empty · network 2 requests
  artifact .retest/runs/2026-12-08T21-05-37.624Z/diagnostics/examples-task-retest-ts-sa-2i509v6rzrjac-pupjyt7d4j-web-1fszmh3anyupd.jsonl
  console covers top level document, same process frames, out of process frames, dedicated workers, service workers; not shared workers
  network covers top level document, same process frames, out of process frames, dedicated workers, service workers; not shared workers

  Requests
     142 ms  n1    GET    200     1.3 ms  http://127.0.0.1:64042/  during goto
     251 ms  n2    POST   200     0.9 ms  http://127.0.0.1:64042/api/tasks  during click getByTestId('save-task')

  ✗ examples/task.retest.ts › saves a task  5.3s

    Check failed     toHaveText
    Locator          getByTestId('saved-task')
    Page             "Tasks" at http://127.0.0.1:64042/
    - Expected       "Release checklist"
    + Received       "Release checklis"
    Compared         whole text, zero-width spaces and soft hyphens dropped, ends trimmed, each run of spaces or line breaks read as one space
    Waited           5s for toHaveText, looked 14 times, limit 5s

    examples/task.retest.ts:7:48
      5 │   await page.getByTestId('task-title').fill('Release checklist')
      6 │   await page.getByTestId('save-task').click()
    › 7 │   await expect(page.getByTestId('saved-task')).toHaveText('Release checklist')
      8 │ })

    Screenshot       .retest/runs/2026-12-08T21-05-37.624Z/artifacts/examples-task-retest-ts-sa-2i509v6rzrjac-pupjyt7d4j-web-1fszmh3anyupd-failure.png
    Diagnostics      web: console empty · network 2 requests · .retest/runs/2026-12-08T21-05-37.624Z/diagnostics/examples-task-retest-ts-sa-2i509v6rzrjac-pupjyt7d4j-web-1fszmh3anyupd.jsonl
    Rerun            npx retest run examples/task.retest.ts:3
    Inspect          npx retest inspect .retest/runs/2026-12-08T21-05-37.624Z --test "examples/task.retest.ts > saves a task"`;

// The inspect output's colours, its words untouched: the test's name and its
// place, how it ended, each step's time quiet and the step coloured as Retest
// output, the details under a step quiet as Retest prints them, the
// diagnostics' labels and each request's status, and then the card as the
// card is coloured everywhere on the page.
const HEADING = /^( {2})(\S+)( › )(.+?)( {2})((?:\S+=\S+ {2})?)(\S+:\d+:\d+)$/;
const SUMMARY = /^( {2})(Failed|Passed)( · .+)$/;
const STEP = /^( {2})( *\d[\d.]*(?: ms|s))( {2})(\S.*)$/;
const DETAIL = /^( {15,})(\S.*)$/;
const SECTION = /^( {2})(Diagnostics|Requests)(.*)$/;
const ARTIFACT = /^( {2})(artifact)( )(\S+)$/;
const COVERAGE = /^( {2})((?:console|network) covers .+)$/;
const REQUEST = /^( {2})( *\d[\d.]*(?: ms|s))( {2})([a-z]\d+ +)([A-Z]+ +)(\d{3})( +)(\d[\d.]*(?: ms|s))( {2})(\S+)(.*)$/;

function plain(text: string): TerminalSegment {
  return { text, tone: 'plain' };
}

function inspectLine(line: string): TerminalSegment[] {
  const heading = HEADING.exec(line);
  if (heading) {
    const [, indent = '', file = '', between = '', name = '', gap = '', target = '', place = ''] = heading;
    return [
      plain(indent),
      { text: file, tone: 'property' },
      { text: between, tone: 'dim' },
      { text: name, tone: 'bold' },
      plain(gap),
      { text: target, tone: 'dim' },
      { text: place, tone: 'dim' },
    ];
  }
  const summary = SUMMARY.exec(line);
  if (summary) {
    const [, indent = '', status = '', rest = ''] = summary;
    return [plain(indent), { text: status, tone: status === 'Passed' ? 'pass' : 'fail' }, { text: rest, tone: 'dim' }];
  }
  const request = REQUEST.exec(line);
  if (request) {
    const [, indent = '', time = '', gap = '', id = '', method = '', status = '', space = '', took = '', gapAfter = '', url = '', during = ''] = request;
    return [
      plain(indent),
      { text: time, tone: 'dim' },
      plain(gap),
      { text: id, tone: 'dim' },
      plain(method),
      { text: status, tone: status.startsWith('2') ? 'pass' : 'fail' },
      plain(space),
      { text: took, tone: 'dim' },
      plain(gapAfter),
      { text: url, tone: 'property' },
      { text: during, tone: 'dim' },
    ];
  }
  const step = STEP.exec(line);
  if (step) {
    const [, indent = '', time = '', gap = '', text = ''] = step;
    // A failed step ends with the failure's class, read like the agent report's own first words.
    const failed = text.endsWith(' check_failed');
    const ending: TerminalSegment[] = failed ? [plain(' '), { text: 'check_failed', tone: 'keyword' }] : [];
    return [plain(indent), { text: time, tone: 'dim' }, plain(gap), ...colourRetest(failed ? text.slice(0, -' check_failed'.length) : text), ...ending];
  }
  const detail = DETAIL.exec(line);
  if (detail) return [plain(detail[1] ?? ''), { text: detail[2] ?? '', tone: 'dim' }];
  const section = SECTION.exec(line);
  if (section) return [plain(section[1] ?? ''), { text: section[2] ?? '', tone: 'bold' }, ...colourRetest(section[3] ?? '')];
  const artifact = ARTIFACT.exec(line);
  if (artifact) return [plain(artifact[1] ?? ''), { text: artifact[2] ?? '', tone: 'dim' }, plain(artifact[3] ?? ''), { text: artifact[4] ?? '', tone: 'property' }];
  const coverage = COVERAGE.exec(line);
  if (coverage) return [plain(coverage[1] ?? ''), { text: coverage[2] ?? '', tone: 'dim' }];
  return colourCardLine(line);
}

const lines = INSPECTED.split('\n').map(inspectLine);
</script>
