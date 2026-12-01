// The words the look engine's pin part throws once the page has removed the pinned element. They sit apart from the
// engine (finders-engine.ts) so that errors.ts reads them without loading the engine: the engine writes its parts with
// `ownPart` (joined-selector.ts) as it loads, and joined-selector.ts loads errors.ts.

/** The words of the error the pin part throws once the page has removed the pinned element. */
export const pinGoneText = 'The element a Retest action is pinned to left the document.'
