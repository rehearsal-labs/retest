<template>
  <!-- What Retest printed, line for line, in the mono face. A line keeps its
       spaces, so the columns Retest lines up stay lined up; a line longer than
       its pane scrolls rather than wrapping. The type is a step under the
       code's, which fits a failure card's long lines whole on a wide screen
       and a run's command beside the longest test. A line not printed yet
       keeps its place, so nothing under the pane moves while the output
       arrives. -->
  <pre class="retest-terminal overflow-x-auto text-11 leading-4.5 text-foreground"><code><motion.span
    v-for="(line, index) in lines"
    :key="index"
    :animate="{ opacity: index < shown ? 1 : 0 }"
    class="block min-h-4.5"
    :initial="false"
    :transition="print"
  ><span
    v-for="(segment, position) in line"
    :key="position"
    :class="toneClass(segment.tone)"
  >{{ segment.text }}</span></motion.span></code></pre>
</template>

<script lang="ts">
import type { CodeTone } from '~~/shared/highlight';
import { motion } from 'motion-v';
import { highlight } from '~~/shared/highlight';
import { CODE_TONE_CLASS } from '~/utils/code-tokens';

// The colours every terminal on the page draws Retest's output in. The words
// are always Retest's own, character for character; only their colour is
// the page's, so a reader sees at a glance what passed, what failed, what to
// run and where things are. Code takes the code colours every block on the
// site uses (CODE_TONE_CLASS); outcomes take the theme's pass and fail marks.

/** A terminal's own colours: Retest's styles, and the theme's pass and fail. */
type OwnTone = 'dim' | 'bold' | 'fail' | 'failBold' | 'pass' | 'passMark' | 'failMark';

/** How a run of output is coloured: one of the terminal's own, or a kind of code. */
export type TerminalTone = OwnTone | CodeTone;
export type TerminalSegment = { text: string; tone: TerminalTone };

// A mark is a shape and takes the brighter step; words take the readable one.
const OWN_TONE: Record<OwnTone, string> = {
  dim: 'text-muted-foreground',
  bold: 'font-semibold',
  fail: 'text-mark-fail-text',
  failBold: 'font-semibold text-mark-fail-text',
  pass: 'text-mark-pass-text',
  passMark: 'text-mark-pass',
  failMark: 'text-mark-fail',
};

function isOwnTone(tone: TerminalTone): tone is OwnTone {
  return Object.hasOwn(OWN_TONE, tone);
}

export function toneClass(tone: TerminalTone): string {
  return isOwnTone(tone) ? OWN_TONE[tone] : CODE_TONE_CLASS[tone];
}

// What stands out in a line of Retest's output, in the order a line is read
// for it: the marks and the counts, the command and its options, quoted
// values, the calls a check names, and the places on disk and on the web.
const WORDS_SOURCE = [
  String.raw`(?<passMark>✓)`,
  String.raw`(?<failMark>✗)`,
  String.raw`(?<passed>\b\d+ passed\b)`,
  String.raw`(?<failed>\b\d+ failed\b)`,
  String.raw`(?<exitPassed>\bexit 0\b)`,
  String.raw`(?<exitFailed>\bexit [1-9]\d*\b)`,
  String.raw`(?<command>\bnpx retest (?:run|inspect)\b)`,
  String.raw`(?<flag>(?<=^|\s)--[a-z][\w-]*)`,
  String.raw`(?<string>"[^"]*"|'[^']*')`,
  String.raw`(?<call>\b(?:getBy\w+|toHaveText)\b)`,
  String.raw`(?<path>[\w./-]*\.retest\.ts(?::\d+)*|\.retest\/runs\/\S*|https?:\/\/\S+)`,
  String.raw`(?<punctuation>[()])`,
].join('|');

const WORD_TONE: Record<string, TerminalTone> = {
  passMark: 'passMark',
  failMark: 'failMark',
  passed: 'pass',
  failed: 'fail',
  exitPassed: 'pass',
  exitFailed: 'fail',
  command: 'command',
  flag: 'flag',
  string: 'string',
  call: 'function',
  path: 'property',
  punctuation: 'punctuation',
};

// A coding agent's report reads by its first words, which name each fact, and
// by the word that hands over from what was expected to what was found.
const AGENT_WORDS = new RegExp(String.raw`(?<key>\breceived\b)|${WORDS_SOURCE}`, 'gu');
const WORDS = new RegExp(WORDS_SOURCE, 'gu');
const AGENT_KEY = /^(\s*)(retest:|fail|check_failed|expected|compared|screenshot|diagnostics|scope|next:)(?=\s)/u;

function colourWith(text: string, pattern: RegExp, base: TerminalTone): TerminalSegment[] {
  const segments: TerminalSegment[] = [];
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    const at = match.index ?? 0;
    if (at > last) segments.push({ text: text.slice(last, at), tone: base });
    const group = Object.entries(match.groups ?? {}).find(([, value]) => value !== undefined)?.[0] ?? '';
    segments.push({ text: match[0], tone: group === 'key' ? 'keyword' : (WORD_TONE[group] ?? base) });
    last = at + match[0].length;
  }
  if (last < text.length) segments.push({ text: text.slice(last), tone: base });
  return segments;
}

/** A run of Retest's output with its marks, counts, commands, values and places coloured. */
export function colourRetest(text: string, base: TerminalTone = 'plain'): TerminalSegment[] {
  return colourWith(text, WORDS, base);
}

/**
 * How a line of a passing run is coloured, its words untouched: each pattern
 * covers a whole line, and each of its groups takes the tone at the same place
 * in `tones`. The header names Retest in bold, a file stands in the colour of
 * places, a starting browser or app is quiet, a passed test has its green
 * mark, its targets in the colour of types and its time quiet, a note under a
 * test is quiet, and the summary's labels are quiet beside values coloured as
 * Retest output.
 */
const RUN_STYLES: { pattern: RegExp; tones: TerminalTone[] }[] = [
  { pattern: /^( {2})(retest)( .+)$/, tones: ['plain', 'bold', 'plain'] },
  { pattern: /^( {2})(\S+\.retest\.ts)( {2})(\d+ tests?)$/, tones: ['plain', 'property', 'plain', 'dim'] },
  { pattern: /^( {2})(started .+|\S+ on (?:macOS|iOS Simulator .+))$/, tones: ['plain', 'dim'] },
  {
    pattern: /^( {4})(✓)( .+?)( {2})([^\s=]+=[^\s(]+ \(.+\))( {2})(\d+ ms|[\d.]+m?s)$/,
    tones: ['plain', 'passMark', 'plain', 'plain', 'type', 'plain', 'dim'],
  },
  { pattern: /^( {4})(✓)( .+?)( {2})(\d+ ms|[\d.]+m?s)$/, tones: ['plain', 'passMark', 'plain', 'plain', 'dim'] },
  { pattern: /^( {6})(\S.*)$/, tones: ['plain', 'dim'] },
  { pattern: /^( {2}Exit +)(0)$/, tones: ['dim', 'pass'] },
];

/** A summary row: its label quiet, its value coloured as Retest output. */
const RUN_SUMMARY_ROW = /^( {2})(Tests|Checks|AI checks|Diagnostics|Time|Output)( +)(\S.*)$/;

/** A line of what `retest run` prints for a passing run, coloured by its structure. */
export function colourRunLine(line: string): TerminalSegment[] {
  for (const { pattern, tones } of RUN_STYLES) {
    const match = line.match(pattern);
    if (!match) continue;
    return tones.map((tone, index) => ({ text: match[index + 1] ?? '', tone }));
  }
  const row = RUN_SUMMARY_ROW.exec(line);
  if (row) {
    const [, indent = '', label = '', gap = '', value = ''] = row;
    return [
      { text: indent, tone: 'plain' },
      { text: label, tone: 'dim' },
      { text: gap, tone: 'plain' },
      ...colourRetest(value),
    ];
  }
  return [{ text: line, tone: 'plain' }];
}

// The card's colours, its words untouched: the heading's red cross and the
// test's file; each label in the quiet colour with its value in the text
// colour, and the values that are code, places or commands coloured as such;
// what was expected in green and what was found in red; the failing line of
// the test in the code frame coloured as code, its neighbours quiet; and the
// counts and the exit code in the colour of how the run ended.
const LABELS = 'Check failed|Locator|Page|- Expected|\\+ Received|Compared|Waited|Screenshot|Diagnostics|Scope|Rerun|Inspect';
const LABEL_TONE: Partial<Record<string, TerminalTone>> = {
  'Check failed': 'failBold',
  '- Expected': 'pass',
  '+ Received': 'fail',
};

const HEADING = /^( {2})(✗)( )(\S+)( › )(.+?)( {2})(\S+)$/;
const LABELLED = new RegExp(`^( {4})(${LABELS})( +)(\\S.*)$`);
const FRAME_PLACE = /^( {4})(\S+:\d+:\d+)$/;
const FRAME_FAILING = /^( {4})(›)( )(\d+)( │)(.*)$/;
const FRAME_LINE = /^( {6})(\d+)( │)(.*)$/;
const SUMMARY = /^( {2})(Tests|Checks|Time|Output)( +)(\S.*)$/;
const EXIT = /^( {2})(Exit)( +)(\d+)$/;

function plain(text: string): TerminalSegment {
  return { text, tone: 'plain' };
}

/** A line of Retest's failure card, coloured by its structure. */
export function colourCardLine(line: string): TerminalSegment[] {
  const heading = HEADING.exec(line);
  if (heading) {
    const [, indent = '', mark = '', space = '', file = '', between = '', name = '', gap = '', time = ''] = heading;
    return [
      plain(indent),
      { text: mark, tone: 'failMark' },
      plain(space),
      { text: file, tone: 'property' },
      { text: between, tone: 'dim' },
      { text: name, tone: 'bold' },
      plain(gap),
      { text: time, tone: 'dim' },
    ];
  }
  const labelled = LABELLED.exec(line);
  if (labelled) {
    const [, indent = '', label = '', gap = '', value = ''] = labelled;
    return [plain(indent), { text: label, tone: LABEL_TONE[label] ?? 'dim' }, plain(gap), ...colourRetest(value)];
  }
  const place = FRAME_PLACE.exec(line);
  if (place) return [plain(place[1] ?? ''), ...colourRetest(place[2] ?? '')];
  const failing = FRAME_FAILING.exec(line);
  if (failing) {
    const [, indent = '', mark = '', space = '', number = '', bar = '', code = ''] = failing;
    const tokens = highlight(code, 'typescript')[0] ?? [];
    return [
      plain(indent),
      { text: mark, tone: 'failMark' },
      plain(space),
      { text: number, tone: 'bold' },
      { text: bar, tone: 'dim' },
      ...tokens.map(token => ({ text: token.text, tone: token.tone })),
    ];
  }
  const frame = FRAME_LINE.exec(line);
  if (frame) {
    const [, indent = '', number = '', bar = '', code = ''] = frame;
    return [plain(indent), { text: number, tone: 'dim' }, { text: bar, tone: 'dim' }, { text: code, tone: 'dim' }];
  }
  const summary = SUMMARY.exec(line);
  if (summary) {
    const [, indent = '', label = '', gap = '', value = ''] = summary;
    return [plain(indent), { text: label, tone: 'dim' }, plain(gap), ...colourRetest(value)];
  }
  const exit = EXIT.exec(line);
  if (exit) {
    const [, indent = '', label = '', gap = '', code = ''] = exit;
    return [plain(indent), { text: label, tone: 'dim' }, plain(gap), { text: code, tone: code === '0' ? 'pass' : 'fail' }];
  }
  return colourRetest(line);
}

/** A line of Retest's report for a coding agent: its first word quietly marked, the rest as Retest output. */
export function colourAgentLine(line: string): TerminalSegment[] {
  const key = AGENT_KEY.exec(line);
  if (!key) return colourWith(line, AGENT_WORDS, 'plain');
  const [whole, indent = '', word = ''] = key;
  const head: TerminalSegment[] = [
    { text: indent, tone: 'plain' },
    { text: word, tone: word === 'retest:' ? 'bold' : 'keyword' },
  ];
  return [...head.filter(segment => segment.text), ...colourWith(line.slice(whole.length), AGENT_WORDS, 'plain')];
}
</script>

<script setup lang="ts">
const props = defineProps<{
  lines: TerminalSegment[][];
  /** How many lines have printed; every line unless the caller is printing them. */
  printed?: number;
}>();

const shown = computed(() => props.printed ?? props.lines.length);

// A line arrives the way a terminal writes it: at once, softened by a frame
// or two, and not softened at all for a reader who asked for less motion.
const reducedMotion = usePreferredReducedMotion();
const print = computed(() => ({ duration: reducedMotion.value === 'reduce' ? 0 : 0.12, ease: 'easeOut' as const }));
</script>

<style scoped>
/* The box-drawing bar and the arrow in a code frame are drawn by these faces
   on every system, so a frame reads as one column. */
.retest-terminal {
  font-family: ui-monospace, 'SF Mono', 'Menlo', 'DejaVu Sans Mono', 'Noto Sans Mono', monospace;
}
</style>
