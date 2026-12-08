import type { CodeTone } from '~~/shared/highlight';

// The class each kind of token takes, shared by every block that draws code.
// The colours are theme tokens (`--code-*` in assets/css/tailwind.css), so a
// block reads the same in the docs and on the Retest page, in both themes. A
// shell command is a call, so it takes a call's colour; an option is a key.
export const CODE_TONE_CLASS: Record<CodeTone, string> = {
  plain: '',
  keyword: 'text-code-keyword',
  string: 'text-code-string',
  function: 'text-code-function',
  property: 'text-code-property',
  number: 'text-code-number',
  type: 'text-code-type',
  comment: 'text-code-comment',
  punctuation: 'text-code-punctuation',
  command: 'text-code-function',
  flag: 'text-code-property',
  prompt: 'select-none text-code-comment',
};
