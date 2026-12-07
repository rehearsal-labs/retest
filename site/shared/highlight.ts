import type { DocCodeLanguage } from './docs-types.ts';

// Line-by-line syntax highlighter for TypeScript, JSON and shell code
// blocks. Tokens it cannot classify stay plain.

/**
 * What a piece of code is, which decides its colour (`TONE_CLASS` in
 * shared/docs-source.ts).
 *
 * - `function`: a name being called, such as `goto` in `page.goto('/')`.
 * - `property`: a key or a member that is read, such as `baseUrl:` or `env` in
 *   `process.env`, and a key in JSON.
 * - `number`: a literal value that is not a string: numbers, booleans, `null`, `undefined`.
 * - `type`: a type name where one is easy to tell: after a type annotation's
 *   colon, inside `<...>`, after `interface`, `extends`, `new` and the like.
 * - `punctuation`: brackets, commas, dots, colons and operators.
 * - `command`, `flag`, `prompt`: a shell line's command, its options, and the
 *   `$` drawn before it, which is never copied.
 */
export type CodeTone
  = | 'plain'
    | 'keyword'
    | 'string'
    | 'function'
    | 'property'
    | 'number'
    | 'type'
    | 'comment'
    | 'punctuation'
    | 'command'
    | 'flag'
    | 'prompt';
export type CodeToken = { text: string; tone: CodeTone };

/** What a classifier knows of a match: its line, where it starts, the last non-blank token and the text after it. */
type TokenContext = { line: string; at: number; before: string; after: string };
/** A token that reaches past the match, to `end`: a regular expression, which only the scanner tells from division. */
type Claim = { tone: CodeTone; end: number };
type Classify = (match: RegExpExecArray, context: TokenContext) => CodeTone | Claim;

/**
 * Splits a line into the pattern's matches, classified, and the text between
 * them, plain. `before` is the last token that was not blank, so a name can
 * tell whether it follows a dot or a colon. A classifier may claim a longer
 * token than the match, and the scan carries on after it.
 */
function tokensFrom(line: string, pattern: RegExp, classify: Classify): CodeToken[] {
  const scanner = new RegExp(pattern.source, pattern.flags);
  const tokens: CodeToken[] = [];
  let last = 0;
  let before = '';
  for (let match = scanner.exec(line); match; match = scanner.exec(line)) {
    const at = match.index;
    const gap = line.slice(last, at);
    if (gap) tokens.push({ text: gap, tone: 'plain' });
    if (gap.trim()) before = gap.trim();
    const matched = at + match[0].length;
    const classified = classify(match, { line, at, before, after: line.slice(matched) });
    const claim = typeof classified === 'string' ? { tone: classified, end: matched } : classified;
    const text = line.slice(at, claim.end);
    tokens.push({ text, tone: claim.tone });
    before = text.trim() || before;
    last = claim.end;
    scanner.lastIndex = claim.end;
  }
  if (last < line.length) tokens.push({ text: line.slice(last), tone: 'plain' });
  return tokens;
}

/** Neighbours of the same tone joined, and empty pieces dropped, so a line is as few spans as it can be. */
function merged(tokens: CodeToken[]): CodeToken[] {
  const lines: CodeToken[] = [];
  for (const token of tokens) {
    if (!token.text) continue;
    const previous = lines.at(-1);
    if (previous?.tone === token.tone) previous.text += token.text;
    else lines.push({ ...token });
  }
  return lines;
}

// TypeScript ---------------------------------------------------------------

const TYPESCRIPT = new RegExp([
  // 1: a line comment, or a block comment that may run on past the line.
  /(\/\/.*$|\/\*.*?(?:\*\/|$))/.source,
  // 2: a quoted or template string. One the line does not close runs to the
  // end of it, as an editor draws it, so no string is ever looked for twice.
  /('(?:\\.|[^'\\])*\\?(?:'|$)|"(?:\\.|[^"\\])*\\?(?:"|$)|`(?:\\.|[^`\\])*\\?(?:`|$))/.source,
  // 3: a number: decimal with separators and an exponent, hex, binary, octal, big.
  /(\b(?:0[xX][\da-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?)n?\b)/.source,
  // 4: a name.
  /([A-Za-z_$][\w$]*)/.source,
  // 5: punctuation and operators; a slash alone, which may start a regular
  // expression (regexEnd), so it never swallows a comment or a pattern.
  /([{}()[\];,.:?<>=!+\-*%&|^~@#]+|\/)/.source,
].join('|'), 'g');

const KEYWORDS = new Set(`abstract as async await break case catch class const continue declare default
  delete do else enum export extends finally for from function if implements import in infer instanceof
  interface is keyof let module namespace new of override private protected public readonly return
  satisfies static super switch this throw try type typeof var while yield`.split(/\s+/));
const LITERALS = new Set(['true', 'false', 'null', 'undefined', 'NaN', 'Infinity']);
const PRIMITIVE_TYPES = new Set(['any', 'bigint', 'boolean', 'never', 'number', 'object', 'string', 'symbol', 'unknown', 'void']);
/** The words a type name follows: `interface Register`, `extends Base`, `new Error(...)`, `as Task`. */
const TYPE_AFTER = new Set(['as', 'class', 'enum', 'extends', 'implements', 'instanceof', 'interface', 'keyof', 'new', 'satisfies', 'type']);
/** A call, a generic call (`get<Task>(`) or an optional one (`run?.(`). */
const CALLED = /^\s*(?:<[\w$\s,.[\]|&'"]*>\s*)?(?:\?\.)?\(/;
/** A key in an object literal or an interface: `baseUrl:`, `title?:`, but not `a ? b : c` or `a::b`. */
const KEYED = /^\s*\??:(?!:)/;

const isPascal = (word: string) => /^[A-Z][A-Za-z\d]*$/.test(word);

/**
 * A type annotation's colon (`): Task`, `task: Task`), a generic's angle bracket
 * or a union's bar. An object's value after a colon looks the same, so only a
 * name that reads as a type (a built-in one, or a capitalised one that is not
 * called or read from) is taken for one.
 */
function inTypePosition(word: string, { before, after }: TokenContext): boolean {
  if (TYPE_AFTER.has(before) && !KEYWORDS.has(word)) return true;
  const opensType = /(?:^|[^:]):$|<$|(?:^|[^|])\|$|(?:^|[^&])&$/.test(before);
  if (!opensType) return false;
  if (PRIMITIVE_TYPES.has(word)) return true;
  return isPascal(word) && !/^\s*[.(]/.test(after);
}

function nameTone(word: string, context: TokenContext): CodeTone {
  const { before, after } = context;
  const member = before.endsWith('.') && !before.endsWith('...');
  if (member) return CALLED.test(after) ? 'function' : 'property';
  if (LITERALS.has(word)) return 'number';
  if (KEYED.test(after) && (before === '' || /[{,]$/.test(before))) return 'property';
  if (inTypePosition(word, context)) return 'type';
  if (KEYWORDS.has(word)) return 'keyword';
  if (CALLED.test(after)) return 'function';
  return 'plain';
}

/** The tokens after which a slash starts a regular expression rather than dividing. */
const REGEX_AFTER = new Set(['return', 'typeof']);
const REGEX_FLAGS = /[dgimsuyv]*/y;

function opensRegex(before: string): boolean {
  return before === '' || REGEX_AFTER.has(before) || '(,=:[!&|?{};>'.includes(before.at(-1) ?? '');
}

/**
 * Where a regular expression that starts with the slash at `at` ends, flags
 * included, or -1 when the line does not close it. A slash after a backslash
 * or inside `[...]` does not close it.
 */
function regexEnd(line: string, at: number): number {
  if (/[\s*/]/.test(line[at + 1] ?? ' ')) return -1;
  let inClass = false;
  let index = at + 1;
  while (index < line.length) {
    const char = line[index];
    if (char === '/' && !inClass) {
      REGEX_FLAGS.lastIndex = index + 1;
      return index + 1 + (REGEX_FLAGS.exec(line)?.[0].length ?? 0);
    }
    if (char === '[' || char === ']') inClass = char === '[';
    index += char === '\\' ? 2 : 1;
  }
  return -1;
}

/**
 * A classifier for one line. A slash where a value could start is tried as a
 * regular expression; once one runs off the end of the line, the rest of the
 * line's slashes are punctuation, so a line is never scanned to its end twice.
 */
function typescriptClassifier(): Classify {
  let regexClosed = true;
  return (match, context) => {
    if (match[1]) return 'comment';
    if (match[2]) return 'string';
    if (match[3]) return 'number';
    if (match[4]) return nameTone(match[4], context);
    if (match[0] !== '/' || !regexClosed || !opensRegex(context.before)) return 'punctuation';
    const end = regexEnd(context.line, context.at);
    regexClosed = end !== -1;
    return regexClosed ? { tone: 'string', end } : 'punctuation';
  };
}

/** What a line leaves open for the next one: a block comment, a template string, or nothing. */
type TypescriptCarry = 'comment' | 'template' | null;

/** The part of a line that closes what the line before left open, and the rest of the line. */
function closeCarry(line: string, carry: TypescriptCarry): { head: CodeToken | null; rest: string; open: boolean } {
  if (!carry) return { head: null, rest: line, open: false };
  const close = carry === 'comment' ? /^.*?\*\// : /^(?:\\.|[^`\\])*`/;
  const end = close.exec(line)?.[0].length;
  const tone = carry === 'comment' ? 'comment' : 'string';
  if (end === undefined) return { head: { text: line, tone }, rest: '', open: true };
  return { head: { text: line.slice(0, end), tone }, rest: line.slice(end), open: false };
}

/** Whether a template string's last backtick closes it: an odd run of backslashes before it escapes it. */
function closesTemplate(text: string): boolean {
  if (text.length < 2 || !text.endsWith('`')) return false;
  let backslashes = 0;
  while (text[text.length - 2 - backslashes] === '\\') backslashes += 1;
  return backslashes % 2 === 0;
}

/** Whether a line's last token opens a block comment or a template string it does not close. */
function carryAfter(tokens: CodeToken[]): TypescriptCarry {
  const last = tokens.at(-1);
  if (!last) return null;
  const { text, tone } = last;
  if (tone === 'comment' && text.startsWith('/*') && !(text.length >= 4 && text.endsWith('*/'))) return 'comment';
  if (tone === 'string' && text.startsWith('`') && !closesTemplate(text)) return 'template';
  return null;
}

function typescriptLines(lines: string[]): CodeToken[][] {
  let carry: TypescriptCarry = null;
  return lines.map((line) => {
    const { head, rest, open } = closeCarry(line, carry);
    if (open) return merged(head ? [head] : []);
    const tokens = tokensFrom(rest, TYPESCRIPT, typescriptClassifier());
    carry = carryAfter(tokens);
    return merged(head ? [head, ...tokens] : tokens);
  });
}

// JSON ---------------------------------------------------------------------

/** A key (a string before a colon), a string, a literal, a number, punctuation. */
const JSON_TOKENS = /("(?:\\.|[^"\\])*")(?=\s*:)|("(?:\\.|[^"\\])*\\?(?:"|$))|\b(true|false|null)\b|(-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)|([{}[\],:])/g;

function jsonLine(line: string): CodeToken[] {
  return merged(tokensFrom(line, JSON_TOKENS, (match) => {
    if (match[1]) return 'property';
    if (match[2]) return 'string';
    if (match[3] || match[4]) return 'number';
    return 'punctuation';
  }));
}

// Shell --------------------------------------------------------------------

const SHELL_WORDS = new RegExp([
  // 1: a quoted string, or a <placeholder> to fill in. A double-quoted string
  // the line does not close runs to its end, so none is looked for twice.
  /('[^']*'|"(?:\\.|[^"\\])*\\?(?:"|$)|<[^>\s]+>)/.source,
  // 2: a comment, after a space.
  /((?<=^|\s)#.*$)/.source,
  // 3: what joins commands, which puts a command next.
  /(&&|\|\||[|;])/.source,
  // 4: a redirect, or a backslash that carries the line on.
  /(>>?|\\$)/.source,
  // 5: an option, `-D` as much as `--json`, so the whole pattern ignores case.
  /((?<=^|\s)--?[a-z][\w-]*)/i.source,
  // 6: any other word.
  /([^\s'"|;&<>]+)/.source,
].join('|'), 'gi');

/**
 * A command line's words. The first word is the command, and so is the first
 * after `&&`, `||`, `|` or `;`; a line that carries on from the one before
 * starts with arguments.
 */
function shellWords(text: string, startsWithCommand: boolean): CodeToken[] {
  let expectCommand = startsWithCommand;
  return tokensFrom(text, SHELL_WORDS, (match) => {
    const command = expectCommand;
    expectCommand = Boolean(match[3]);
    if (match[1]) return 'string';
    if (match[2]) return 'comment';
    if (match[3] || match[4]) return 'punctuation';
    if (match[5]) return 'flag';
    return command ? 'command' : 'plain';
  });
}

/**
 * One shell line: a prompt, then the command and its arguments. A comment line
 * has no prompt, nor does a blank line or a line that continues the one before
 * it (the one before ended with a backslash).
 */
function shellLine(line: string, continues: boolean): CodeToken[] {
  if (!line.trim()) return merged([{ text: line, tone: 'plain' }]);
  if (/^\s*#/.test(line)) return [{ text: line, tone: 'comment' }];
  if (continues) return merged(shellWords(line, false));
  return merged([{ text: '$ ', tone: 'prompt' }, ...shellWords(line, true)]);
}

// --------------------------------------------------------------------------

/**
 * Every line of a block as coloured tokens, with every character of the source
 * in them, trailing spaces and blank lines too; a caller that draws a block
 * decides what to leave off its end. A prompt token is drawn but never copied.
 */
export function highlight(source: string, language: DocCodeLanguage): CodeToken[][] {
  const lines = source.split('\n');
  switch (language) {
    case 'shell':
      return lines.map((line, index) => shellLine(line, index > 0 && (lines[index - 1] ?? '').trimEnd().endsWith('\\')));
    case 'typescript':
      return typescriptLines(lines);
    case 'json':
      return lines.map(jsonLine);
    case 'text':
      return lines.map(line => (line ? [{ text: line, tone: 'plain' }] : []));
  }
}

/**
 * What a code block's Copy button copies. zsh runs a pasted comment as a
 * command called "#", so a shell block copies its commands alone: no prompt,
 * no comment line, no comment after a command. Any other block copies as written.
 */
export function codeToCopy(source: string, language: DocCodeLanguage): string {
  if (language !== 'shell') return source.trimEnd();
  return highlight(source, language)
    .map(line => line
      .filter(token => token.tone !== 'prompt' && token.tone !== 'comment')
      .map(token => token.text)
      .join('')
      .trimEnd())
    .filter(line => line.trim().length > 0)
    .join('\n');
}
