// Ported from Playwright 1.65.1, `packages/isomorphic/locatorUtils.ts` (`getByTestIdSelector`,
// `encodeTestIdAttributeName`) and `packages/isomorphic/stringUtils.ts` (`escapeForAttributeSelector`,
// `escapeRegexForSelector`) (https://github.com/microsoft/playwright).
// Copyright (c) Microsoft Corporation.
// Licensed under the Apache License, Version 2.0 (http://www.apache.org/licenses/LICENSE-2.0). See NOTICE.

// The selector Playwright's own `getByTestId` builds, for an attribute the config names (C-004). Playwright reads its
// attribute from one setting of the library (`selectors.setTestIdAttribute`), which every page of the process shares;
// Retest builds the selector for the attribute each step names instead, so no run's setting reaches another's. The
// runner and the driver check the attribute is a plain name first (`testIdAttributeProblem`), so it can never close
// the brackets or start another selector.

/**
 * Playwright's selector for a test id read from `attribute`: the whole value, case and all, for text, or a pattern
 * searched for in it, with its own flags.
 *
 * @example testIdSelector('data-test', 'save') // 'internal:testid=[data-test="save"s]'
 * @example testIdSelector('data-cy', /^task-/) // 'internal:testid=[data-cy=/^task-/]'
 */
export function testIdSelector(attribute: string, testId: string | RegExp): string {
  return `internal:testid=[${encodedAttribute(attribute)}=${attributeValue(testId)}]`
}

// `encodeTestIdAttributeName`: a name with a comma goes in quotes. A plain name never has one.
function encodedAttribute(attribute: string): string {
  return attribute.includes(',') ? JSON.stringify(attribute) : attribute
}

// `escapeForAttributeSelector(value, true)`: text in double quotes with `\` and `"` escaped, and `s` for an exact match.
function attributeValue(value: string | RegExp): string {
  if (typeof value !== 'string') return regexForSelector(value)
  return `"${value.replace(/\\/g, '\\\\').replace(/["]/g, '\\"')}"s`
}

// `escapeRegexForSelector`: a pattern as written, with each quote escaped and `>>` broken, so Playwright's split never
// reads one inside it; one with the `u` or `v` flag as it is.
function regexForSelector(pattern: RegExp): string {
  if (pattern.unicode || pattern.unicodeSets) return String(pattern)
  return String(pattern)
    .replace(/(^|[^\\])(\\\\)*(["'`])/g, '$1$2\\$3')
    .replace(/>>/g, '\\>\\>')
}
