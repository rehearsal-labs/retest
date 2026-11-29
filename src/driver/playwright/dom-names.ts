// Playwright's own type declarations name four types of the browser's document model: Node, HTMLElement, SVGElement and
// HTMLElementTagNameMap. Retest compiles for Node.js without TypeScript's DOM library, which would declare them, so
// they are declared here, empty, for those declarations to compile. Nothing in Retest's own code holds a value of one:
// code that runs in a page is written as text and passed to the page, as the old drivers' page scripts are.

declare global {
  interface Node {}
  interface HTMLElement {}
  interface SVGElement {}
  interface HTMLElementTagNameMap {}
}

export {}
